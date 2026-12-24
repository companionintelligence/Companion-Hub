# Lights on the AI pool drawing: feedback

December 23, 2026 · [Session worksheet](2026-12-23-pool-reach-lights.md)

The page reads the in-flight counters and the routing log seconds apart. The first version compared them as if they were one reading. An independent review replayed the page's own polling and found two sentences that were wrong for seconds at a time: "request in progress" after the log already had the end, and "no requests were running" while a peer waited for its first word. Both passed the unit tests, because every test handed over both readings at once.

It also found two checks that could not fail. jsdom measures every element as 0 pixels wide, and a drawing that narrow never has lights, so a test that expects no light passes whatever the code does. Mock the width in such a test, and see the light appear in one case before you expect it to be missing in another.
