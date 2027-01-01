# Speech-triggered pool turns

This change follows [the Hub workflow](../AGENT_WORKFLOW.md). A local deployment needed a way to overlap instruction processing with speech recognition while keeping the existing app-facing inference guard and the default chat path.

## Implementation and review

The common package exports a typed speech-turn helper. It uses an authenticated fetch function and a single session for onset, final transcript and cancellation. The separately provisioned worker implements the short-lived ticket. Endpoints and credentials stay out of app state. An independent review found a cancellation race before receipt arrival. The helper now checks the abort signal before handing text to the transport, and a regression test covers it. Failed cancellation and invalid receipts have explicit error paths.

## Tests and scope

The inference suites and TypeScript validation passed. Live private pool tests confirmed start, cancel, immediate reuse, commit, streamed usage, and termination. The standard chat completion still works. The feature is opt-in and requires the separately installed backend. Pool routing affinity alone cannot guarantee continuity across different owners of the same alias.

The original compatibility check used Hub 0.3.28. A clean checkout of that tag reproduced failures in hardware recommendations, the simulated stack rollback and Vietnamese count forms. The latter was sensitive to the installed Node 26 patch version. Existing model recommendations, installer behavior and language files stay unchanged.
