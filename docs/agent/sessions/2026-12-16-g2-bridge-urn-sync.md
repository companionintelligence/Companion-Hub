# G2 Bridge installed URN in Portal sync

> Session worksheet for the 2026-12-16 Hub source change.

## Meta

| Field | Value |
| --- | --- |
| Slug | g2-bridge-urn-sync |
| Date | 2026-12-16 |
| Agent | Codex |
| Task | User request: one secure Companion G2 app and CES integration |

## Goal

Give Portal the installed app identity it needs before it can distinguish the
official Bridge from a similarly named Public web route.

## Steps taken

1. Inspected `ExposureSyncService` and `createAppUrn`; the installed record is
   keyed by app name plus store slug, while the public hostname can change.
2. Added `storeAppUrn` to each exposed app entry and the Portal sync type.
3. Asserted the installed identity in the lifecycle suite and documented its
   limited role in the backend system map.

## Decisions

| Decision | Rationale |
| --- | --- |
| Report the installed DB URN, not the subdomain | Names and hostnames alone do not prove the route's store source. |
| Leave the Hub infrastructure entry without a URN | It is not a Marketplace install. |
| Leave manually exposed ports without a URN | A forwarded port is not an installed store package; Portal must clear prior provenance on replacement. |
| Keep this a draft prerequisite | Portal owner pairing and a verified token proxy do not exist yet. |

## Files touched

- `packages/backend/src/modules/app-lifecycle/exposure-sync.service.ts`
- `packages/backend/src/modules/cloudflare/cloudflare-client.service.ts`
- `packages/backend/src/modules/app-lifecycle/__tests__/app-lifecycle.service.test.ts`
- `docs/system/backend.md`

## Tests run

- [x] Backend TypeScript after building `@ci-hub/common`: passed.
- [x] Focused lifecycle test: 835 passed.
- [x] `agentctl spec check --repo .`: checked `app-lifecycle` and `pool-fail-closed` passed; whole command exited 1 on unrelated, planned `error-report-consent` model naming/lock issues.
- [ ] Hub source run: attempted `pnpm run local`; blocked by absent `.env.local` after the launcher found Docker unavailable.
- [ ] `bin/agent-validate-shift --skip-visual --skip-benchmark`: lint and all-package typecheck passed; its test stage failed with 1 unchanged generated-assets mismatch after 4,160 passing tests and 29 skips. OpenAPI was not reached.

## Open items / handoff

Portal #1154 must rebase after issuer gate #1153 and remain draft. Verify an
official installed Bridge's digest and owner-gated route before any gateway
selects this URN; this field alone grants no access.

## Reviews run

Independent security review found no immediate bypass; its exposed-port
contract mismatch was repaired and covered by the normal and config.json
fallback lifecycle tests. The reviewer confirmed the repair. The full shift
gate and a running Hub smoke test remain open before merge.
