# Native icon targets in Hub

2026-12-31 · Codex · @docs/agent/AGENT_WORKFLOW.md

## Goal

Use CI Common button sizing and keyboard focus while preserving the Hub's public build and compact toolbars.

## Changes

- Vendored the 1.10.0 token files, icon button stylesheet and matching design linter from CI Common. The vendor checker owns the exact CSS bytes, alongside the other generated token files.
- Connected the existing Button icon variant to the shared class. The header's theme and phone menu actions have localized titles. Decorative icons leave the existing accessible names intact.
- Kept the dashboard view switch, search clear and settings copy buttons within their fixed-height controls.

## Verification

- The vendor checker matched all 42 pinned files. Style canon, production frontend build, TypeScript and Biome checks passed.
- The targeted Button, header and utility suites passed 40 tests. The two registered specifications passed 43 tests. The full frontend suite passed 5,132 tests with one skipped. An earlier run reported a timer after the SSE toast test unmounted, so the full test gate ran again.
- Chromium loaded the built app with synthetic data and Manrope at 320, 390 and 1440 pixels. Verified keyboard focus, named menu and theme actions, page width, switching dashboard views, searching and clearing without control overflow.
- [Matched Settings captures](../../native-controls) use baseline `38ec679`, dark mode at 390 pixels and light mode at 320 and 1440 pixels. No appliance or account was used.
