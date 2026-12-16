# Glasses bridge owner contract

| Field | Value |
| --- | --- |
| Slug | `glasses-bridge-owner` |
| Date | 2026-12-15 |
| Agent | Codex |
| Task | Bind the CI glasses bridge to the paired Portal owner without broadening app trust. |

## Goal and decisions

The official glasses bridge needs the verified Portal subject of the Hub owner to accept Portal JWTs. The Hub emits that subject only for the official-store bridge, with a registered organization, a single active owner, and an identity link from the configured Portal origin. Every uncertain case leaves it unset. A static subject in the listing, a form entry, or a third-party manifest would not establish that identity.

The app env is generated at install/start; a transfer of ownership needs regeneration and restart. Hub edge login is a separate cookie gate, so a phone test needs a scoped app route with the bridge's own OIDC enabled. The listing remains quarantined.

## Files and verification

- `packages/common/src/schemas/app-info.ts`: optional subject mapping.
- `packages/backend/src/modules/apps/app.helpers.ts`, `apps.module.ts`: owner lookup and injection.
- `packages/backend/src/modules/apps/__tests__/app.helpers.trust-material.test.ts`, `packages/common/src/schemas/__tests__/hub-integration.test.ts`: accepted and refused cases.
- `packages/backend/src/modules/app-lifecycle/commands/__tests__/subnet-move-trusted-proxies.test.ts`: constructor fixture.
- `docs/system/marketplace-app-portability.md`: owner and phone-route contract.

Focused backend tests: 32 passed; common schema tests: 75 passed; workspace TypeScript check passed; changed-file Biome check passed. The full unit test gate was run separately and its final result is recorded in the PR. A live Hub app run and physical G2 beta QA are pending a verified bridge image and scoped route.

## Handoff

Review the security boundary independently before merging. Deploy this Hub change before the dependent CI-Marketplace mapping; keep the catalog hidden until image, phone-reachable fixed origin, and beta QA are verified. Recheck owner-subject env after any ownership transfer.
