# Voice admission and follow-ups

2027-01-01 · Codex · @docs/agent/AGENT_WORKFLOW.md

During an isolated pool test, the worker refused a second speaker with HTTP 429. The pool treated it as a hop failure and the second caller saw 502. A generic upstream failure cannot tell the client whether a ticket exists.

The worker can now signal a voice slot conflict before it issues a ticket. The shared client defaults to one destination. Applications can opt into an alternate for that specific refusal only. The client snapshots completed history at onset and reuses it at commit. The tests cover cancellation, duplicate commits, ambiguous conflicts, expired tickets and authentication errors.

In a private Hub run, a second speaker received the conflict, a fresh authorized chat session answered a synthetic question, and the first ticket remained available for cancellation. History returned a complete answer over the pool. The updated worker is a separate deployment. No production backend setting changed.
