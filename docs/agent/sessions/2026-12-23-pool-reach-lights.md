# Lights on the AI pool drawing

December 23, 2026 · Claude Code

The **AI pool** tab draws this Hub with its paired Hubs around it. The drawing already had a badge with the number of requests this Hub had sent over a link. That badge is now hollow while the log says that no reply has started, and there is also a word in front of the line under a Hub's name (**replying**, **no reply yet**, **using this Hub**), a sentence under the drawing that names those links too, and one light along the spoke each time a reading confirms the work. [frontend.md](../../system/frontend.md#ai-pool-drawing) says how it works.

The drawing also got better proportions: names get the width they need first, and the spokes take the rest.

## Decisions

- **Two readings have to agree.** A link gets its word only when the routing log has an open row for it and the in-flight counter in `/pool/status` is above zero. Neither is enough alone: a row that never closes would light a link for good, and the counter doesn't say whether a reply has started, or whose requests this Hub's own engines are working on. The two are read seconds apart. If only the counter has a request and it is the newer reading, the sentence says **request in progress**. In any other disagreement the drawing adds nothing.
- **One light per reading, and no loops.** The style guide asks for short, subtle motion, and a light that loops would claim a request is still running long after it ended. Nobody misses anything without the lights, because the words say the same. Phones don't get them, and neither do readers who asked for reduced motion.
- **The log is read every 5 seconds only while it helps**: with the AI pool tab open and a request to or from another Hub running. Otherwise it stays at 15 seconds, and so does `/pool/status`.
- **`peerId` was already in every row** the backend returns. Only the frontend's type left it out, so the API didn't change.

## Tests

`pool-flow.test.ts` covers which links count as working, and the tests for the drawing, the tab, the page and the polling were extended. Each rule was broken on purpose once to see its test fail.

I also watched the running page with made-up answers from the API. The log was read every 5 seconds only while a request was open, each reading gave one burst of lights, and phones and reduced motion got none. I looked at the drawing in the four colorways, in light and dark, with 1 to 16 Hubs.

`tsc`, `lint:ci`, `check:openapi`, `check:workflows`, `knip` and `test:entrypoint` pass. The whole frontend, backend and script suites ran on a busy machine, where 36 of about 24,400 tests failed, most of them on a time limit. Every one of their files passes in a smaller run, where the backend and script tests had 3 minutes instead of 5 or 15 seconds. The tests of `packages/common` and `packages/openclaw-plugin` pass. `agentctl spec check` passes the pool entry. It still exits with an error, from `spec/error-report-consent/index.md` and `spec/index.md`, which this change doesn't touch.

Not run: the backend's integration tests, the end-to-end tests, `cargo test`, `test:visual`, the benchmarks, and `bin/agent-validate-shift` as one command. It hasn't been tried on a real pool.

## Handoff

- `docs/agent/TEST_INVENTORY.md` was already out of date. Only the row for the new test was added by hand, because regenerating it would have pulled in about 110 rows of other work.
- Portal has its own copy of this drawing in the **AI Pool** section of its Home page, in the old proportions.
