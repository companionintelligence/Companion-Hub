# Glasses bridge owner contract

| Field | Value |
| --- | --- |
| Slug | `glasses-bridge-owner` |
| Date | 2026-12-15 |
| Agent | Codex |
| Task | Bind the CI glasses bridge to the paired Portal owner without broadening app trust. |

## Goal and decisions

The official glasses bridge needs the verified Portal subject of the Hub owner to accept Portal JWTs. The Hub emits that subject only for the official-store bridge, with a registered organization, a single active owner, and an identity link from the configured Portal origin. Every uncertain case leaves it unset. A static subject in the listing, a form entry, or a third-party manifest would not establish that identity.

The app env is generated at install/start; a transfer of ownership needs regeneration and restart. On the official Public web bridge route, Traefik checks Portal's paired-organization owner role and the active local owner link for each bearer request. Demotion, revocation, unpair, unlink, and lookup failure deny the next request. Private VPN Serve bypasses this check. The listing remains quarantined.

## Files and verification

- `packages/common/src/schemas/app-info.ts`: optional subject mapping.
- `packages/backend/src/modules/apps/app.helpers.ts`, `apps.module.ts`: owner lookup and injection.
- `packages/backend/src/modules/auth/auth.controller.ts`: request-time owner gate on the official bridge Public web route.
- `packages/backend/src/modules/apps/__tests__/app.helpers.trust-material.test.ts`, `packages/common/src/schemas/__tests__/hub-integration.test.ts`: accepted and refused cases.
- `packages/backend/src/modules/app-lifecycle/commands/__tests__/subnet-move-trusted-proxies.test.ts`: constructor fixture.
- `docs/system/marketplace-app-portability.md`: owner and phone-route contract.

After security review fixes, focused backend auth/router tests passed (662), common Traefik-label tests passed (121), Marketplace manifest tests passed separately (20,180), and workspace TypeScript and Biome checks passed. The previous full unit test gate had a frontend failure and is not recorded as passing. A live Hub app run and physical G2 beta QA are pending a verified bridge image and Public web route.

## Handoff

Review the security boundary independently before merging. Deploy this Hub change before the dependent CI-Marketplace mapping; keep the catalog hidden until image, phone-reachable fixed origin, and beta QA are verified. Recheck owner-subject env after any ownership transfer.
