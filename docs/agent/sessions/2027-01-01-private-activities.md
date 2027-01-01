# Private activities on Home

2027-01-01 · Codex · @docs/agent/AGENT_WORKFLOW.md

## Goal

Let people check their installed spatial apps and optional AI routing before continuing into Memory. Keep observations, task names, and account credentials out of the public checks and launch URL.

## Changes

- Added a signed-in Home card, English strings and dashboard tests under `packages/frontend/src/modules/dashboard` and `packages/common/i18n/translations`. Documented the marker contract in [Frontend](../../system/frontend.md).
- Restricted availability checks to official installs and requests initiated by the user. Require one running Memory installation with a verifiable marker and usable address for the fixed Activities destination.
- Kept each app’s status independent. Cloud or peer routing settings and unavailable models remain visible without starting an inference request. Unknown policy stays unknown.

## Verification and limits

- Lint and workspace type checking passed. The 11 dashboard test files passed all 116 tests, including URL rejection, inventory changes, and model routing.
- A separate fixture exercise compared installed app versions and markers to matched candidate builds. The installed set lacked Scan and the matching markers. This was a read-only inventory check. The running Hub was unchanged.
- `bin/agent-validate-shift --skip-visual --skip-benchmark` did not pass. The broader run reported failures in hardware recommendations, the stack updater, and the Lemonade and ROCm setup tests. Stopped that run under resource pressure. The full visual, benchmark, OpenAPI and live Home UI checks remain unverified.
- Generated the implementation security and wrap maintainability review prompts. Independent model review remains open.
