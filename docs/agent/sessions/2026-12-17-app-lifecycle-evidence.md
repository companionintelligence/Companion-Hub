# App lifecycle verification

December 17, 2026 · Codex

The lifecycle registry entry now runs the existing deadline and operation-registry suites. The suites exercise the five-minute reply margin, competing claims, stale request IDs, and when a completed request releases its app slot.

The [agent workflow](../AGENT_WORKFLOW.md) review identified that the previous constants suite only covered data-directory resolution. The registry now runs all three suites and lists the test files as evidence. All 39 tests passed against the worktree based on `9208d0f37`.

The full spec check reported an invalid module path in `spec/error-report-consent/index.md` and a duplicate `index` module. An archive of the baseline spec files reproduced both errors.

The validation scope was the registry and its existing backend tests. The local Hub stack, OpenAPI generation, visual checks, and benchmarks were outside this change.
