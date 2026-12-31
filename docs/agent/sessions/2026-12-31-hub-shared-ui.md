# Shared Hub controls

2026-12-31 · Codex · @docs/agent/AGENT_WORKFLOW.md

## Goal

Bring the Hub web interface closer to CI Common and give reviewers matching screenshots of the changes.

## Changes

- Pinned the three token files and design linter to CI Common 1.9.0 and refreshed their vendored copies. The controls share the kit's font, corner radii, icon sizes and spacing across color schemes.
- Added labeled icons to Settings tabs and reused one heading component across the settings cards. Paired fields share a row on wider screens. Home shows each installed app's status beside an icon in both views.
- Added coverage for utility overrides, status labels, the active phone menu destination and the accessible names of the tabs.

## Verification

- Node 26.15.1 passed the production frontend build, the vendor, brand and palette checks, and `bin/agent-validate-shift --skip-visual --skip-benchmark` including lint, type checks, workspace tests and the OpenAPI drift check. Frontend tests reported 5,105 passed and one skipped.
- In place of the live-stack visual lane, Chromium loaded the production SPA with local synthetic API responses at 320, 390, 768, 1024 and 1366 pixels across the four color schemes. Checked Settings keyboard navigation, field alignment, page overflow, Home search, list view and clearing the search. The browser checks used no appliance or real sign-in.
- [Screenshots](../../images/shared-ui) use the same fixture data, Manrope and viewports before and after. The baseline is `4d40370`. The mobile images use the dark theme and desktop uses the light theme.
