# Avatar window

December 31, 2026 · Codex · [Agent workflow](../AGENT_WORKFLOW.md)

The user requested a small neural portrait window in Hub. [AppActions](../../../packages/frontend/src/modules/app/containers/app-actions/app-actions.tsx) adds the shortcut next to Open for the two official Avatar listings. A direct window lets the installed app handle camera permission. The installed web image needs to support `/?mini=neural`.

The [app action tests](../../../packages/frontend/src/modules/app/containers/app-actions/app-actions.test.tsx) cover the official store, running status, GUI, availability, local port changes, public HTTPS, address filtering and native handoff. All 158 tests passed. A headless Chromium check at 390 px mounted AppActions in local Vite with a simulated available app. The popup received only the installed origin and `/?mini=neural`. Its opener was null and its referrer empty.

The frontend build passed. `bin/agent-validate-shift` passed lint, type checks, tests and OpenAPI. Its login and dashboard visual suite stopped before screenshots because RabbitMQ was unavailable. No live appliance or native shell was used.

A follow-up tested the older images. The [regression tests](../../../packages/frontend/src/modules/app/containers/app-actions/app-actions.test.tsx) caught the shortcut appearing before Update installed the new image. The action now reads the installed counter for each official listing and leaves the ordinary Update action in place. The focused launcher and external opener suites passed all 185 cases.
