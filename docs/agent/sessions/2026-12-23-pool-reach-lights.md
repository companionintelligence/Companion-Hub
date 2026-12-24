# Lights on the AI pool drawing

December 23, 2026 · Claude Code

The **AI pool** tab draws this Hub with its paired Hubs around it. The drawing already had a badge with the number of requests on a busy link. That badge is now hollow while no reply has started, and there is also a word in front of the line under a Hub's name (**replying**, **no reply yet**, **using this Hub**), a sentence under the drawing that names the same links, and one light along the spoke each time a reading confirms the work. [frontend.md](../../system/frontend.md#ai-pool-drawing) says how it works.

The drawing also got better proportions: names get the width they need first, and the spokes take the rest.

## Decisions

- **Two readings have to agree.** A link counts as working only when the routing log has an open row for it and the in-flight counter in `/pool/status` is above zero. Either one alone can be stale: a row that never closes would light a link for good, and the counter doesn't say in which direction the work goes. The two are read seconds apart, so where they disagree the newer one counts, or the drawing says nothing.
- **One light per reading, and no loops.** The style guide asks for short, subtle motion, and a light that loops would claim a request is still running long after it ended. Nobody misses anything without the lights, because the words say the same. Phones don't get them, and neither do readers who asked for reduced motion.
- **The log is read every 5 seconds only while it helps**: with the AI pool tab open and a request to or from another Hub running. Otherwise it stays at 15 seconds, and so does `/pool/status`.
- **`peerId` was already in every row** the backend returns. Only the frontend's type left it out, so the API didn't change.

## Tests

`pool-flow.test.ts` covers which links count as working, and the tests for the drawing, the tab, the page and the polling were extended. Each rule was broken on purpose once to see its test fail.

I also watched the running page with made-up answers from the API. The log was read every 5 seconds only while a request was open, each reading gave one burst of lights, and phones and reduced motion got none. I looked at the drawing in the four colorways, in light and dark, with 1 to 16 Hubs.

`tsc`, `lint:ci`, `check:openapi`, `check:workflows`, `knip` and `test:entrypoint` pass. The whole frontend, backend and script suites ran on a busy machine, where 36 of about 24,400 tests failed, most of them on a time limit. Every one of their files passes when it runs alone. `agentctl spec check` passes the pool entry. It also reports errors in `spec/error-report-consent/index.md`, which this change doesn't touch.

Not run: `cargo test`, `test:visual`, the benchmarks, and `bin/agent-validate-shift` as one command. It hasn't been tried on a real pool.

## Handoff

- `docs/agent/TEST_INVENTORY.md` was already out of date. Only the row for the new test was added by hand, because regenerating it would have pulled in about 110 rows of other work.
- Portal has its own copy of this drawing in the **AI Pool** section of its Home page, in the old proportions.
