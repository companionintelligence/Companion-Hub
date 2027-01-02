# Hub Pool (multi-Hub inference pooling)

Hub Pool lets two or more CI-Hub devices you operate on the same tailnet share inference capacity: an app on one Hub can be served by a paired Hub that has the requested model, chosen mainly by how few requests it has in flight, with automatic failover if a node stops responding. It builds on the existing [Tailscale private VPN](private-vpn.md) integration — there is no separate certificate system to manage, and no extra discovery protocol is needed (LAN discovery over multicast DNS is optional and off by default). (Hub Pool does have a peer protocol of its own — a version-negotiated `/identify`, the PIN handshake and pinned Ed25519 identities, described below — but it rides the tailnet rather than replacing it.) More than one directory can *name* a candidate (see [Where pairing candidates come from](#where-pairing-candidates-come-from)), but the transport never changes: every peer is stored under its tailnet name and reached at `https://<fqdn>` over the tailnet.

This complements, and does not replace, the existing single-node model recommendation described in [`MODEL_REGISTRY.md`](MODEL_REGISTRY.md): hardware-aware model selection still runs per node, unchanged. Hub Pool only changes *where* a resolved model actually runs once more than one Hub is paired.

## Set up a pool

A pool is two or more Hubs that you operate on one tailnet. You pair them once. After that, an app on either Hub can run on whichever Hub has the model and is better placed to serve it. Each Hub gives itself a head start: when both Hubs have the model, queue depth alone moves work to the peer only if the peer has at least two fewer requests in flight (by default). Measured speed, a busy local engine, and other steps can also change the order. See [Placement order, step by step](#placement-order-step-by-step).

**Each Hub approves its own request.** The Hub that sends a request waits, and an operator on the other Hub approves it. Nothing is pooled until then, and the sender cannot approve for the other Hub.

**Pairing is an introduction to another machine.** The guide never chooses a Hub for you, and a tailnet can contain Hubs that are not yours. Choose only Hubs you operate, and approve only requests from Hubs you recognize.

Use the [guide](#set-up-with-the-guide) in the Hub UI, or the [CLI](#set-up-with-the-cli) on a Hub with no dashboard. Both use the same Hub API, so you can start in one and finish in the other.

### Before you start

Check these on every Hub in the pool:

1. **Same tailnet.** Each Hub is signed in to the same Tailscale account. See [`private-vpn.md`](private-vpn.md). A Hub on another tailnet is never offered, and a Hub refuses a request from a name outside its own tailnet.
2. **MagicDNS and HTTPS certificates.** Both are on for the tailnet (Tailscale admin console → DNS). Hubs reach each other at their tailnet names over HTTPS, and a Hub publishes itself at that name once Tailscale connects. To check certificates across many machines, see [The TLS certificate](fleet-setup.md#the-tls-certificate).
3. **Hub Pool is on.** It is on by default. To check, open **Settings → Network → Hub Pool** or run `cihub pool status`. If it is off, turn it on there or run `cihub pool enable`. If `HUB_POOL_USER_DISABLED=true` is in the Hub's `.env`, the setting cannot override it: remove that line and restart the Hub. A desktop install keeps two copies of the file; see [Kill switches](#kill-switches-three-levels-one-precedence).

The guide's **Check** step tests items 2 and 3 for you. If a Hub fails any of these, run `cihub pool doctor` on it. Its C1, C2, and C3 checks name a missing tailnet name, a Hub that Tailscale does not publish, or a Hub that cannot see the host's tailscaled.

### Set up with the guide

Open the guide from any of these places:

- **Home.** The **Pool your Hubs** card appears when the Hub is registered with Portal, Tailscale is connected, Hub Pool is on, the Hub has no paired or pending Hubs, and you have not dismissed the card. Select **Set up Hub Pool**. The browser stores the dismissal, so the desktop app and each address you use to open the Hub keep their own.
- **Home, on a Hub that received a request.** A card reading **1 Hub wants to join your pool** has a **Review request** button (**Review requests** when several wait). Dismissing the Pool your Hubs card does not hide it. See [Approve on the other Hub](#approve-on-the-other-hub).
- **Settings → Network → Hub Pool.** While no Hub is paired, a **Set up Hub Pool** callout sits at the top. A request that still waits does not count as paired, so the callout stays and the guide opens on **Approve**. Once at least one Hub is paired, **Add Hubs** replaces the callout and opens the guide at the scan. Neither shows if `HUB_POOL_USER_DISABLED=true` is in the Hub's `.env`.
- **First-run setup.** When Tailscale is connected, an optional **Pool with your other Hubs** section opens the guide. It does not affect whether you can finish setup.

The two Home cards show only to someone who can manage the Hub. A member does not see them, because the Hub refuses a member every step of pairing.

The guide is a dialog, full screen on a phone. Its four steps are **Check**, **Find**, **Connect**, and **Approve**. On a phone, the step row becomes "Step 2 of 4 · Find" over a progress bar.

1. **Check.** The guide tests that Hub Pool is on, Tailscale is connected with a tailnet name, HTTPS certificates are available, Tailscale accepts changes from this Hub, and this Hub sends work to paired Hubs. Each check reads **Ready**, **Warning**, or **Needs action**. A check with a fix has a button: **Turn on Hub Pool**, **Connect Tailscale**, or **Open Tailscale DNS settings**. **Continue** stays off while a check needs action, and reads **Continue anyway** when there are only warnings. If every check is ready, the guide skips this step.
2. **Find.** The guide scans your tailnet when the step opens and when you select **Rescan**. It never scans on a timer, because each scan contacts every unpaired device on the tailnet. Hubs appear as cards, sorted by name and two to a row on a wide screen. Each card has an OS chip and an **Online** or **Offline** chip, when the tailnet reports them.

   **Nothing is selected.** Choose the Hubs you want, or select **Select all**. The main button reads **Choose Hubs** until you choose one, then **Send 1 request**, **Send 2 requests**, and so on. To pair with a PIN, open **Have a PIN?** and type all six digits. While you have typed only part of a PIN, the send button stays off. Generate the PIN on the other Hub, under **Settings → Network → Hub Pool**. That Hub shows the digits once, with the time they expire. A PIN works for one Hub at a time, so the field is off unless exactly one Hub is chosen.
3. **Connect.** The guide sends one request to each Hub you chose and shows a result per Hub: **Request sent**, or **Not sent** with what to check. Select **Retry** beside one Hub, or **Retry failed requests** for all of them. Then select **Continue**.
4. **Approve.** Each other Hub has to approve its request. See [Approve on the other Hub](#approve-on-the-other-hub). This step shows:
   - **Waiting for approval:** Hubs that have not answered, each with **Cancel request**. Cancelling may not reach the other Hub. If it already received the request, reject it there too.
   - **Requests from other Hubs:** requests that arrived here, each with its key fingerprint (or, for a request sent without a PIN, a note that it carried no key), **Approve**, and **Reject**.
   - **Connected Hubs:** cards with the Hub's hardware tier (**High-end**, **Mid-range**, or **CPU only**), the engines that are running, a model count, and **Verified**.

   A Hub is verified after its first health check, which comes within one poll of the approval (30 seconds by default, `poolHealthPollSeconds`). When the first Hub is verified, a **Your pool is ready** summary shows the connected Hubs and the models in the pool. **Add another Hub** returns to **Find**, and **Done** closes the guide.

   While a request waits, the guide reads this Hub's pool status every 3 seconds, for up to 10 minutes, then offers **Check again**. It never rescans the tailnet. A Hub that needs you shows what to do and an **Unpair** button: one that no longer recognizes this Hub, one that refuses its credentials, or one that never received your approval. A Hub that is only unreachable gets no button, because it rejoins by itself.

**Closing the guide is safe.** It reads its state from the Hub each time it opens. If any Hub is paired or waiting, it opens on **Approve**, and it never sends a request again by itself. A request already on its way when you close the guide carries on, and shows as waiting when you reopen it.

### Approve on the other Hub

The request reaches the other Hub as an incoming pending request. On that Hub, use any of these:

- **Home.** The review card (**1 Hub wants to join your pool**) appears whenever a request waits and Hub Pool is on. Home reads the pool status every 30 seconds, so it can take that long to appear. Select **Review request**. The guide opens on its last step, with **Approve** and **Reject** beside the request.
- **Settings → Network → Hub Pool → Pending requests.** Select **Approve** or **Reject** beside the request.
- **CLI.** Run `cihub pool peers` to read the request's ID, then `cihub pool approve <id>` or `cihub pool reject <id>`.

Approve a request only from a Hub you recognize. Each request shows the requester's tailnet name. A request that carried a PIN also shows the requester's key fingerprint: compare it with the fingerprint the requesting Hub shows under **Pairing PIN**, or in `cihub pool status` under **This node**. A request that carried no PIN has no key, so its name is only a claim.

Approving lets each Hub send inference requests to the other, and the Hub that serves a request receives its full prompt. A paired Hub also reads the names of the models this Hub has downloaded, its hardware tier, its number of requests in flight, placement figures such as measured speed and context caps, and aggregate container counts and resource totals. The container figures hold no container names. `poolShareContainerStats` turns them off.

Some limits to know:

- A request waits 24 hours. After that, both Hubs drop it.
- A PIN lasts 10 minutes, works once, and is destroyed by its fifth wrong guess.
- A Hub holds at most 20 pending requests. It refuses more until you approve or reject some.
- When you approve, your Hub calls the requester back at `https://<its tailnet name>`. Each Hub therefore has to reach the other over HTTPS. If the call fails, your approval stands but the requester keeps waiting. See [Half paired](#troubleshooting-a-new-pool).

### Set up with the CLI

`cihub pool` manages only the Hub on the machine where you run it, so approval runs on the receiving Hub. The examples use `hub-a`, which sends the request, and `hub-b`, which receives it. Commands that change pairing or settings, such as `pair`, `approve`, `reject`, and `unpair`, ask you to confirm with `[y/N]`. `pairing-pin`, `cancel-pin`, `unpin`, and `update` do not ask. On a terminal that cannot prompt, pass `--yes` or set `CI_HUB_ASSUME_YES=1`.

On `hub-a`, check the Hub, find `hub-b`, and send the request:

```bash
cihub pool doctor                              # can this Hub pool, and will peers reach it
cihub pool discover                            # unpaired Hubs this Hub can name
cihub pool pair hub-b.example-tailnet.ts.net   # send the request
```

On `hub-b`, find the request and approve it:

```bash
cihub pool peers            # the request is the row marked in and pending; copy its ID
cihub pool approve <id>     # the ID prefix peers prints, the full ID, or the node name
```

Back on `hub-a`, check the result. The peer shows `connected` once `hub-b` approves:

```bash
cihub pool status
```

**With a PIN.** A PIN shows that whoever sends the request could read `hub-b`'s screen, because the PIN is minted there. It does not replace the approval. Mint it on `hub-b`, the Hub that receives the request, and type it on `hub-a`:

```text
on hub-b:  cihub pool pairing-pin
on hub-a:  cihub pool pair hub-b.example-tailnet.ts.net --pin 123456
on hub-b:  cihub pool peers, then cihub pool approve <id>
```

`cihub pool peers` and `cihub pool approve` print a request's key fingerprint. Compare it with `cihub pool status` → **Identity** on `hub-a` before you approve. With `--yes`, pass it as `--fingerprint <value>`; the approval is refused if it differs.

**By address.** If no directory names `hub-b`, pair by its address. This is command line only, because an address cannot name a Hub and the PIN exchange is what returns the name:

```text
on hub-b:  cihub pool pairing-pin
on hub-a:  cihub pool probe 192.0.2.42
on hub-a:  cihub pool pair 192.0.2.42 --pin 123456
on hub-b:  cihub pool peers, then cihub pool approve <id>
```

Both Hubs still need to be on the same tailnet, because a peer is stored under its tailnet name. See [Finding a peer by address](#finding-a-peer-by-address).

### Troubleshooting a new pool

- **The scan finds nothing.** The guide shows **No Hubs found**. That is not an error: no unpaired Hub on your tailnet answered. Check these in order:
  1. The other Hub is installed, running, and signed in to this tailnet, and its machine is awake.
  2. MagicDNS and HTTPS certificates are on for the tailnet.
  3. The other Hub is published over Tailscale. Run `cihub pool doctor` on it: checks C1, C2, and C3 name a missing tailnet name, a missing Serve entry, or a Hub that cannot see the host's tailscaled.

  The empty state lists the tailnet devices that did not answer as a Hub, which helps you spot a machine that is off or on the wrong account. A device heard only on the local network (LAN discovery, off by default) is unverified and cannot be chosen. Use `cihub pool probe <address>` and a PIN instead.
- **A request stays pending.** It waits for an operator on the other Hub, and stays open for 24 hours. If the other Hub never shows it, that Hub is ignoring the request. A Hub ignores a request without saying so when it already holds a row for the sender's name. Two causes are common:
  - The other Hub has an old row for this Hub, for example after its database was reset. Remove that row on the other Hub (**Paired Hubs → Unpair**, or `cihub pool unpair <this Hub's name>`), cancel the request here (**Cancel request**, or `cihub pool unpair <id>`), and pair again.
  - You sent a request from each Hub. Each Hub holds a row for the request it sent, so each ignores the other's request and both wait. Cancel both, then pair again from one Hub only.
- **A Hub shows unreachable.** Usually it needs no action. A Hub that fails three health checks in a row is marked unreachable, and it rejoins by itself on the next check that works. A Hub marked **identity changed** or **credentials refused** does not recover by waiting: see [A peer whose identity changed](#a-peer-whose-identity-changed).
- **The request vanished.** The guide says "The request to *name* is gone" and offers **Pair again**. The other Hub rejected the request, an operator removed it there, or it expired after 24 hours. Select **Pair again** to send a new one. The guide reports this only for requests it sent since you opened it, and not for one you cancelled yourself.
- **Half paired.** You approved a request, but the requester still lists it as pending, and your Hub lists the requester as unreachable a minute or two later. The approval has not reached the requester. Your Hub's log says `pairing confirmed locally but callback to <name> failed` (read it with `cihub logs`). Make sure each Hub reaches the other over HTTPS, and run `cihub pool doctor` on both. Your Hub sends the approval again at its next health check that reaches the requester, so the pairing then completes by itself, for as long as the request is open (24 hours). If the requester is a Windows PC that answers a ping but not HTTPS, see [Large packets lost on Windows](private-vpn.md#large-packets-lost-on-windows). To start over instead, remove both halves: unpair the requester on your Hub (**Unpair**, or `cihub pool unpair <id>`), cancel the request on the requester if it still lists it, and pair again. Removing only one half can leave a Hub ignoring the new request, as in **A request stays pending**.
- **Not sent.** When the other Hub refused a wrong or expired PIN, the Hub Pool card and the guide both say so. When it turned the request down for another reason (Hub Pool off there, 20 requests already waiting, a sender outside its tailnet), the card shows the reason it gave under the error. The guide says it could not reach the Hub or was declined. An unreachable Hub, a TLS failure or a timeout gets the generic error. The sending Hub's log records each refusal: run `cihub logs` and look for `refused the pairing PIN` or `declined the pairing request`. Then:
  - Check that the other Hub is online and has Hub Pool turned on.
  - If you typed a PIN, generate a fresh one on the other Hub. A PIN works once and lasts 10 minutes.
  - If the other Hub connected to Tailscale a moment ago, wait a minute and try again. Its first HTTPS request can wait on certificate issuance, and a pairing request gives up after 10 seconds.
- **Already paired or pairing.** If this Hub already has a row for that name, whether paired, waiting, or inbound, it refuses to send a second request and answers HTTP 409. The guide reads the pool status again before it sends and shows **Already paired** for such a Hub without sending anything.
- **Check reports a Tailscale problem.** If Tailscale shows connected but the Hub has no tailnet name, turn on MagicDNS for the tailnet in the Tailscale admin console, then select **Check again**. If Tailscale refused to publish this Hub, run the command the guide shows once on the machine that runs the Hub, then select **Check again**. A host Tailscale client accepts changes only from root or its operator. See [Private VPN](private-vpn.md#access-the-hub-itself).

## How it fits together

- **Discovery**: `GET /api/inference/pool/peers/discoverable` lists every unpaired node this Hub can *name*, from up to three directories — the local Tailscale daemon's peer map, the Tailscale Admin API when `TAILSCALE_OAUTH_CLIENT_ID` / `TAILSCALE_OAUTH_CLIENT_SECRET` are configured, and, on a registered Hub, the CI Portal's list of the other Hubs in the same organization that have reported a tailnet name (a Hub reports it at its check-in, which runs about every 15 minutes, so a Hub that just joined the tailnet can take up to 30 minutes to appear there) — and probes each unpaired candidate's `GET /api/inference/pool/identify` (reachable over the tailnet the same way the Hub's own dashboard is) to confirm it is a CI-Hub node. Each candidate also carries the OS and online state the tailnet reports, when it reports them. They are display only: the setup guide shows them as chips. None of the three is required, and a node two of them both name is offered once. A fourth, opt-in source, LAN announcements over multicast DNS (`poolMdnsEnabled`, off by default), adds rows marked **Unverified**. Those rows are not probed and cannot be paired from the UI. A Hub with no directory at all is found by address instead. See [Where pairing candidates come from](#where-pairing-candidates-come-from).
- **Pairing**: a two-way handshake — the requesting Hub sends a token to the candidate; the candidate's operator approves or rejects in **Settings → Network → Hub Pool**; on approval, the candidate issues its own token back. Each side starts out trusting the other with one bearer token per direction (see `hub_pool_peer` in `schema.ts` for the exact model), and every pairing still exchanges one per direction, because a protocol-1 peer has nothing else and the approver's confirm callback falls back to its token when the requester holds no key for it. Each Hub also has a pool node UUID and an Ed25519 identity key, and pairing pins the other side's key: from the PIN exchange (a request that carries a PIN also carries the sender's key, and the answer carries the receiver's, so both are pinned at once), from the authenticated `/pair/confirm`, or, for a pairing made before keys existed, from `/pair/upgrade` on a later health poll. A pairing made without a PIN starts on bearer tokens and moves to a pinned key at a later health check. Requests are then signed (see [Peer identity: PIN pairing and signed requests](#peer-identity-pin-pairing-and-signed-requests)). A side that learned the peer's key from a request keeps presenting its token for a grace window (ten minutes or four health polls, whichever is longer). Once the guard has seen a peer sign, this Hub refuses that peer's bearer token, and both token columns are deleted on the next successful health probe of that peer. Rejecting, or never approving, leaves nothing paired. Rejecting and unpairing both send a best-effort *authenticated* notification, so the other Hub drops its half at once instead of forwarding work to a node that will now refuse it. The notification is signed when this Hub can sign, holds the peer's key and has no grace window open for it; otherwise it carries the token the other side issued.
- **Routing**: every app using `hub_integration.inference` is routed through this Hub's own pool proxy (`/api/inference/pool/*`) instead of a directly-resolved backend URL — this is a global switch, not a per-app setting. By default (`poolRouteAppsAlways`, on) that holds with no peer at all: on a single-node Hub the proxy serves each request from this node's own engines, so one place sees all of the node's inference. With `poolRouteAppsAlways` off and no peer `connected`, apps keep a decode or encode endpoint the operator set in place of this Hub's engines; the engines themselves stay behind the proxy, because their own addresses also take the calls that download, delete and unload models. An official app whose listing sets `manage_models` is the exception (see [Models an app may manage](system/backend.md#models-an-app-may-manage)). The URL is written when an app's environment is generated, so a change to `poolRouteAppsAlways` reaches an app the next time its environment is regenerated. While a peer is connected, a routed app is also handed its chat model from what the *pool* serves — this node's healthy backends plus every usable peer's inventory — filtered by the app's requirements (tool calling, minimum context), and AI apps whose env would change are regenerated and restarted when pool membership changes. See [App inference handout](system/backend.md#app-inference-handout).
- **Ranking**: local backends and connected peers go into a **single** list ordered by queue depth — in-flight inference requests — so a saturated Hub hands work to an idle peer instead of queueing behind itself. The local node gets a deliberate head start of `poolLocalAffinity` queued requests (default 1): a follow-up turn served here reuses the prompt prefix and KV cache the previous turn left resident, while the same turn sent to a peer re-processes the prompt cold — so, on queue depth alone, work moves from this node to a peer only once the peer has more than that many fewer requests in flight (with the default of 1, at least two fewer). A model this node cannot serve goes to a peer regardless, and the later steps in [Placement order, step by step](#placement-order-step-by-step) can reorder the list. In the sort a peer's score is its queue depth plus the head start, this node's score is its own queue depth, and an exact tie stays here. All of this node's healthy engines that list the model share one node-wide queue depth, so they tie with each other. A peer's queue depth is what this Hub has forwarded it and not finished reading back, counted live, plus what the `inFlightRequests` figure the peer published at its last health poll counted beyond this Hub's own forwards of that moment — its apps' work and other nodes', which only the snapshot sees. It is not the larger of the two: the snapshot counts this Hub's forwards too and is up to a poll old, so a node that served this Hub a request seconds ago read as busy until the next poll, and the nodes in use looked busier than an idle slow one (in a fleet retest on 2026-10-01, a 37,571-token turn went to a node predicted at 187 s over one predicted at 6 s whose last request had ended two seconds before). A snapshot older than three health polls (90 seconds at the default cadence) is discarded and the peer ranks as if one request were in flight, or its forwarded count if that is higher: an unmeasured node must never be mistaken for an idle one. Peers that tie on queue depth are ordered by the hardware tier they report, unless `poolPressureWeight` is non-zero, in which case a [GPU-pressure band](#gpu-pressure-a-second-load-signal-amd-only-and-off-by-default) is consulted first — an unmeasured node ranking mid-band, never idle. With `poolPrefixAffinityMaxInFlight` above zero, the node and engine that last served a session are moved to the front of that list while their queue is under the limit — a session being what the app names with `X-Hub-Pool-Session`, else what a digest of its system prompt and first turn, in full, names — see [Prefix affinity](#prefix-affinity). With `poolSlotAwareness` on, an Ollama candidate whose queue already fills the slots its node stated is placed behind every candidate that still has one free — see [Slot-aware placement](#slot-aware-placement). For a chat or completion, a local engine that is generating for work the request cannot join — another model, or the same model at another window — gives up its head start to peers — see [Local engine contention](#local-engine-contention).

  Queue depth counts only requests the proxy placed. Every figure above — this Hub's own in-flight count, the `inFlightRequests` a peer publishes, what this Hub has forwarded — is incremented when a pool proxy hands a request to an engine and decremented when the response finishes; nothing reads the engine's own queue. Traffic that reaches an engine directly — a benchmark's direct `:11434` arm, an app configured with the engine's own URL instead of `hub_integration.inference`, a `curl` from a shell — is invisible to placement, so a node can rank as idle while its engine is full, and the pooled requests sent there queue behind work the ranker never saw. This is not hypothetical: the fleet-qa B5 cell (2026-09-21) measured 5–11 s to the first token on 2-slot nodes from exactly this, the direct arm of the same run holding the slots the pooled arm was placed into. Route every app through the proxy, so that everything an engine serves is something the ranker counted; a direct URL is fine for a one-off probe and wrong for anything that runs alongside pooled traffic. An engine-reported queue depth would close the gap — Ollama exposes none (`/api/ps` says what is loaded, not what is waiting), vLLM's `/metrics` has `vllm:num_requests_waiting` and nothing reads it yet — and until placement reads one, the proxy's own count is the only one it has.

- **The `auto` alias**: an app may ask for model `auto` on any pooled route, exactly as it always could on the peerless `/api/inference/v1` path. The pool resolves it against every node that could take the request — this Hub and each usable peer, by the same rules candidate ranking applies — and picks, in order: the model chosen in **Settings → AI** on the Hub that received the request, wherever in the pool it is served; otherwise the best chat model the pool holds, ranked tool-capable first (known, then unknown, then known tool-less), then 7 B parameters or more, then the catalog's intelligence index, parameter count, how many nodes serve it, and whether this Hub does. Embedding and rerank models are never picked, and the ranking never picks an Ollama Cloud (`:cloud`) tag, which would send the prompt off the appliance — only a Settings → AI choice can name one. The resolved engine id replaces `auto` in the body before candidates are ranked, so a peer holding the model is as eligible as the local engine. `POST /api/show` resolves `auto` the same way, so the model an app is told about is the model its chat runs on; when no local engine holds that model, a peer that does describes it. A pool with no chat model anywhere answers 502 saying so. See `pool-auto-model.ts` for the fleet evidence behind the order: resolving on the entry node alone handed agents `gemma3:1b` and `deepseek-r1:8b` — the latter with `qwen3.6:27b` on the same disk — and a Hub with no local LLM answered 502 while its peers held a dozen. Every Hub in a pool resolves `auto` to the same model unless its Settings say otherwise, so the nodes holding that model carry the pool's `auto` traffic.
- **Failover**: the proxy tries candidates in the ranked order above. It fails over on a connection error, a timeout waiting for response headers (on a streamed request the first byte comes only after model load *and* prompt evaluation, so the budget grows with the prompt: `max(HUB_POOL_FIRST_BYTE_TIMEOUT_MS, bytes/4 ÷ HUB_POOL_MIN_PREFILL_TOKENS_PER_SEC)` — defaults 300 s and 50 tok/s, so a 160 KB agent turn gets 800 s. Ollama's log on beta-max showed a 47k-token turn 98 % evaluated at 296.8 s when a fixed 300 s budget cancelled it and moved the work, cold, to a peer), a 5xx, or a 408/429 — never on an ordinary 4xx, since retrying a malformed request on a different machine wouldn't help. A peer additionally gets failed over on 401/403/404: those come from the peer's *own* pairing checks (it stopped trusting our token, or was unpaired from its side) and say nothing about the app's request, so the request moves to the next node and that peer's cached capabilities are dropped until its next successful health poll. The exception is a 401/403 one of the peer's *engines* gave — a vLLM, Lemonade or oMLX there refusing the key the peer holds for it. A peer marks everything it relays from an engine with `X-Hub-Pool-Backend`, and its own refusals carry no mark, so a marked 401/403 still moves the request to the next node but leaves the pairing and the peer's inventory alone (read as a pairing refusal, it took the peer's Ollama models out of the pool along with the engine that refused), and from the last candidate it goes back to the app as the engine's answer instead of a 502. Either way the Hub warns `check the API key that peer holds for it`, naming the peer and engine — once per peer, engine and status every ten minutes, and at debug in between, because the peer stays a candidate and the refusal recurs on every request that ranks it. The routing-log row for the last-candidate case reads as a refused request (`client-error`, basis `status`); the warning is what says the fault is the peer's key, not the app's request. A peer on a build before the mark is read the old way. Failover stops as soon as a response is committed — once status and headers have gone to the app, a stream that then dies is left to die rather than restarted on another node.
- **The last candidate on this node**: when this node's own engine is the last candidate left in the walk, its budget is multiplied by `HUB_POOL_LAST_LOCAL_BUDGET_FACTOR` (default 4). The budget is there so a slow node reads as failed and the work moves to another one. With nowhere left to move it, the cut only threw away the prompt the engine had read: on a CPU-only machine with no peers, a ~41,000-token OpenClaw turn was cut at 831 s three times in 41 minutes, each retry reading the prompt from token 0 (CI-Hub#2310). The longer budget still ends a request to an engine that has wedged, and the routing-log row carries it as `budgetMs`. A local engine with a peer still behind it keeps the usual budget. The peerless `/api/inference/v1` routes, where this node's engine is always the only candidate, use the same longer budget.
- **A model the Hub refuses to load**: for a request this Hub routes itself, before the proxy sends a chat, completion, or embedding to this node's own engine for a model in the Hub's catalog, the Hub tries to make room for the model. If it refuses the load and another candidate can take the request, the other candidates are tried first and this engine last. What happens when nothing else can serve the request depends on the machine. With unified memory (an APU or Apple Silicon) or no GPU, a model that does not fit, and that neither the Hub nor Ollama can make room for, is not sent to the engine: the Hub answers **503** with its reason, and says to unload a model or choose a smaller one. Otherwise, for example on a discrete GPU, the engine still gets the request, and may put part of the model in system memory. See [Model loading and eviction](system/backend.md#model-loading-and-eviction).
- **A request no node can serve**: some engines answer **500** when the request itself is bad, and every node then gives the same answer. On 2026-09-26 one `qwen3.8:27b` turn with no user message drew `500 {"error":"no user query found in messages"}` from four nodes, and the pool walked all nine candidates for 307 s before returning a 502. The proxy now reads the body of a 500, and only a 500, and returns the engine's own body to the app when the message is a known verdict on the request (`hub-pool-request-error.ts`):
  - **At once** for a conversation with no user turn (Qwen3-family templates, in Ollama, llama-server and vLLM alike) or a chat body with no `messages`. No node could have answered either.
  - **After one more candidate agrees, and only if no candidate still ahead could answer otherwise**, for a malformed message, a chat template that would not render, or a prompt longer than the context window. Another engine, another node's copy of the model, or a larger window might serve these, so the next candidate that answers gets the request. A candidate that fails for another reason confirms nothing. The second candidate is only the next in rank, so its agreement says nothing about one further down: for a malformed message or a template, the walk goes on while any candidate still ahead runs an engine that has not refused (Ollama renders its own template, the others the model's Jinja one). For a prompt that is too long, the second candidate must run the same window, and the walk goes on while any candidate still ahead runs a larger window or one this Hub cannot see. An Ollama candidate runs the request's own `options.num_ctx` on the native routes, and otherwise its node's context cap, which states `OLLAMA_CONTEXT_LENGTH`. Any other engine's window is known only when it is this node's own engine and states the window itself (a local Lemonade states the saved `ctx_size` of the model it holds): a peer's cap says nothing about the window its Lemonade or vLLM was launched with. Placement only moves a capped node back when the pool's own estimate of the prompt (bytes / 4) is over its cap, so two small-window nodes can rank ahead of a large one. Where the walk goes on, it goes on in rank order, as it did before.
  - **When no candidate is left to ask**, a verdict that was waiting for a second node is returned anyway: the only candidate for the model, or the last one the walk reached, refused for one of the reasons above. Until 2026-09-29 the walk ran out holding it, and the app got `502 All N … failed` with no trace of the engine's message — a single Lemonade or llama-server node answering `500 Missing 'content' in message` lost that sentence entirely, and the OpenAI SDKs retried the 502 into the same refusal. It goes to the app exactly as a confirmed verdict would. A walk whose last candidate failed some other way (a timeout, a refused connection, a 503) still ends in the 502, whatever an earlier candidate said, since a node that never answered might have served it.
  - Everything else still fails over: a 500 whose body matches nothing, a 502, 503 or 504, a 408 or 429, a timeout, a refused connection, and the Hub's own 500 from a peer. An error body that is not JSON in one of the engines' shapes, is over 64 KB, or takes more than 5 s to arrive is treated as no verdict.
  - The app gets the engine's body and headers, with **status 400** and `X-Hub-Pool-Upstream-Status: 500`. The OpenAI SDKs retry any 5xx twice on their own, and OpenClaw reported the 2026-09-26 turns as "provider internal error … usually temporary — try again shortly"; a 400 is what the proxy already treats as the request's fault. The exception is a template that would not render, which keeps the engine's 500: it can be the node's own copy of the model, which no change to the request fixes.
  - The routing log records these as `failed` with the engine's status, the node that answered, and `requestError` — see [Operator status and routing log](#operator-status-and-routing-log). `cihub pool status` and `cihub pool log` break them out of the failure count beside hang-ups, for example `3 failed (1 abandoned by the caller, 2 refused as bad requests)`, from the summary's `requestErrors`. None counts against the model's [serving record](#when-a-node-lists-a-model-it-cannot-actually-serve), except a template that would not render, which can be the node's own copy of the model.
- **A 200 that is not an answer**: an engine can answer 200 with output nobody can use. On 2026-09-29 core-2's local Ollama answered `gemma4:e4b` turns with nothing but `<unused49>` tokens, its streams ended without Ollama's closing `{"done":true}` frame, and its non-streamed bodies came back `done: false`. 167 of 237 local gemma4 rows were one or the other, the summary read `served=895 failed=0 failovers=0`, and `poolLocalAffinity` sent every retry from Hermes, OpenClaw and Memory back to the same engine. The proxy now checks every completion it relays on `/api/chat`, `/api/generate`, `/v1/chat/completions` and `/v1/completions` (`hub-pool-output-check.ts`):
  - **Cut off** (`truncated-upstream`): the response lacks its dialect's final frame — `done: true` on Ollama's last line or non-streamed body, `data: [DONE]` or a set `finish_reason` on an OpenAI-compatible stream, `choices[0].finish_reason` on a non-streamed body — or an OpenAI-compatible stream carried an error frame (`data: {"error": …}`), which vLLM follows with `[DONE]` all the same, or the engine's connection dropped part-way through the body. A body not recognisably in the dialect is not judged. Token usage is not a signal: correct peer streams carry none.
  - **Degenerate** (`degenerate-output`): the first 256 characters of generated text, answer and reasoning together, are nothing but `<unusedN>` placeholders — reserved vocabulary a healthy model never emits.
  - A **non-streamed** completion is read whole before anything is sent (it arrives with its headers anyway), so a faulty one **fails over** to the next candidate like a 5xx; on the last candidate it is relayed as the engine gave it. A **stream** is judged on the way past, reading only its first slice and last line, and cannot be recalled once sent: it is recorded, not failed over. A body without `stream` counts as Ollama counts it: `/api/chat` and `/api/generate` stream unless the body says `stream: false` (the OpenAI-compatible routes only when it says `stream: true`), and an answer labelled `application/x-ndjson` or `text/event-stream` is relayed as a stream whatever the request asked for. Holding one of those would send the app nothing until the generation ended.
  - Either way the row settles `failed` on that node with `requestError: { signature, basis: "node" }` — the node's fault, not the request's, so nothing tells the app to fix it — and counts in the summary's `outputFaults`, not `requestErrors`.
  - **Two faults within five minutes** withhold that engine for that model on that node — local or peer — for 60 s, doubling to 15 minutes while it keeps failing its re-probe; one clean, complete answer ends it. A withheld engine is moved behind every other candidate, after the pin and the local head start, so retries go elsewhere; it is still asked if every other candidate fails. One warn line names the engine and the fault when it is withheld. The leaf serving a peer's forward judges the same bytes and strikes its own engine too, so its own apps stop using it. An answer the row records as the node failing is also no [throughput](#throughput-aware-placement) sample: an engine that emits placeholders quickly would otherwise read as a fast one once its withhold ran out. This is the pool's own record, separate from the [serving record](#when-a-node-lists-a-model-it-cannot-actually-serve): a model answering placeholders is loaded, resident and answering 200, all of which clear that one.
- **Client hang-ups**: if the app closes its connection before the response finishes, the proxy aborts the upstream request, so the engine stops instead of prefilling a turn nobody will read (a 47k-token agent turn is about 300 s of prefill on a GPU node). This holds on both ends of a pool hop: the peer that served the work sees the sending Hub's aborted forward close and aborts its own engine request. A hang-up before response headers is never failed over — the turn is not placed on another candidate — and the routing log records it as `failed` with no status, **`clientClosed: true`, and the node it was waiting on**.

  That last part is not cosmetic. Until it was fixed the row was settled with no node at all, which made it identical to the row a request that every candidate rejected produces. On beta-max (2026-09-21) four rows reading

  ```
  2026-09-21 20:09:06Z out  qwen3-coder:30b      -        1/14  30031   ✗ failed
  ```

  were reported as a release blocker — "placement returns no candidate and times out at 30 s" — when placement had ranked **fourteen** candidates, `local` was prefilling the first, and the app had given up after 30 s. The only surviving hint was `attempt`, which is `1` on a hang-up and `candidates.length` when every candidate really failed, and no operator is going to read a routing failure out of that. The same null also put the row in the dashboard's `Unplaced` bucket, which `triage.ts` raises as a red "nothing was even tried at a node" fault.

  So: `cihub pool log` prints `↳ the app closed its connection after 30031 ms; this Hub had not answered yet — not a routing failure` under such a row, and both `cihub pool log` and `cihub pool status` break the count out as `4 failed (4 abandoned by the caller)`. The count stays inside `failed` — the request genuinely went unanswered — but an operator can now tell the two apart at a glance. **The Hub's own `httpServer.requestTimeout = 30_000` in `main.ts` is not the cause, and raising it is not the fix.** It is the first thing an investigator finds when every cut lands at ~30 s, but Node clears that timer once the request has been *received*, so a response that takes minutes is untouched by it — pinned against a real socket in `hub-pool-proxy-timeout.test.ts`. What it does cut is a client that promises a body and never sends it, which is what it is there for. Look upstream instead: the calling app's read timeout, or a reverse proxy between it and the Hub. **A cluster of these is a statement about caller patience against this fleet's time to first byte, not about placement**: a 47k-token turn is ~300 s of prefill on a GPU node here, so any client with a 30 s or 60 s read timeout will produce them whenever a second turn queues behind a first.
- **Recovery**: a peer that fails three consecutive health polls is marked `unreachable` and stops being offered as a candidate, but it keeps being polled — the first successful probe puts it straight back to `connected`. No operator action is needed, and unpairing is never the way to fix a node that was merely offline.

### Placement order, step by step

The Hub that receives a pooled request builds one ordered list and tries its candidates in that order. Only the first step removes a node from the list. Every later step moves a node behind others, so failover can still reach any node that can serve the model. The defaults are the ones in [Operator settings](#operator-settings) and [Required configuration](#required-configuration).

1. **Candidates.** This Hub's healthy engines that list the model, and each paired peer that is connected, switched on for routing, accepting work, and has a healthy engine that lists the model. With `poolOutboundEnabled` off, only this Hub's engines are candidates.
2. **Queue depth.** Fewest requests in flight first. A peer's score is its queue depth plus `poolLocalAffinity` (default 1), and this Hub's engines score the node-wide queue depth. An exact tie stays on this Hub, and peers that tie are ordered by hardware tier. At the default, when this Hub and a peer both have the model, this step ranks the peer first only if it has at least two fewer requests in flight than this Hub.
3. **Prefix affinity.** Off by default (`poolPrefixAffinityMaxInFlight` is `0`). See [Prefix affinity](#prefix-affinity).
4. **Context caps, then prompt ceilings.** These act only when some node states one, and none does by default. A node whose cap is below the window the request asks for, or whose ceiling is below the prompt, moves behind the others.
5. **Slot awareness.** Off by default (`poolSlotAwareness` is `0`).
6. **Measured throughput.** On by default. A candidate predicted to miss the first-byte budget moves behind the others. For an estimated prompt of 6,144 tokens or more, a peer nothing has timed moves behind a timed node that ranked the same and is predicted to meet the budget. Prompts under 4,096 estimated tokens are neither timed nor judged. Turn it off with `HUB_POOL_THROUGHPUT_PLACEMENT=off`.
7. **Local engine contention.** On by default. A local engine that is generating for work the request cannot join gives up its head start to peers. Turn it off with `HUB_POOL_CONTENTION_PLACEMENT=off`.
8. **Pins.** None by default. A pin reorders inside each group the earlier steps made and never adds a node.
9. **Much faster node.** Part of measured throughput, so it follows the same switch. It acts only on an estimated prompt of 6,144 tokens or more, and only between nodes that have a measured speed. Within each group, a node predicted to answer at least 3 times as fast and at least 20 seconds sooner goes ahead of the node that was about to go first, if it has no more requests in flight, or one more and a free slot it has stated. See [Much slower than a node as free](#much-slower-than-a-node-as-free).
10. **Withheld engines.** An engine that has been answering with cut-off or placeholder output moves behind every other candidate, after all the steps above.

Steps 3, 4, 6, 7, and 9 judge only chat and completion requests: `/v1/chat/completions`, `/v1/completions`, `/api/chat`, and `/api/generate`. Step 5 applies to every request that takes an engine slot, embeddings included.

Apps such as Companion Scan can set a shorter time limit for a non-streaming
`POST /api/inference/pool/v1/chat/completions` request. Send `X-Hub-Pool-Timeout-Ms` once
with a decimal integer from 1 through 90000. A malformed or repeated value returns 400.
The limit covers ranking, model loads and all attempts together. Allow time for the reply to
reach the client. When the limit expires, the Hub cancels the upstream request and stops
trying other candidates. It returns HTTP 408 with `error.code=caller_deadline_exceeded`
or closes an answer already in progress. Streaming requests ignore this header.
Clients that omit it keep the usual candidate budgets.

Budgets decide how long the Hub waits on each candidate before it moves to the next:

- By default, a streamed request waits at least 300 seconds for the first byte. The wait grows with the prompt: the estimated token count (bytes divided by 4) divided by 50 tokens per second, when that is longer.
- A non-streamed request gets no response headers until the whole answer is ready, so its budget, at least 300 seconds by default, covers the entire generation.
- This Hub's own engine gets 4 times the budget when it is the last candidate left.

Set these when the Hub starts: `HUB_POOL_FIRST_BYTE_TIMEOUT_MS` (default 300000, floor 15000), `HUB_POOL_MIN_PREFILL_TOKENS_PER_SEC` (default 50), `HUB_POOL_COMPLETION_TIMEOUT_MS` (default 300000), and `HUB_POOL_LAST_LOCAL_BUDGET_FACTOR` (default 4, floor 1). An answer with a success status that is cut off or made of placeholder tokens is retried on another node only when it was not streamed. See **A 200 that is not an answer** under [How it fits together](#how-it-fits-together).

<!-- sources: packages/backend/src/modules/hub-pool/hub-pool-proxy.service.ts (peerCandidates, rankCandidates, applySlowerPlacement, demoteWithheldEngines, PROMPT_CEILING_PATHS, failForSystemMemory), packages/backend/src/modules/hub-pool/hub-pool-budget.ts, packages/backend/src/modules/hub-pool/hub-pool-throughput.service.ts (THROUGHPUT_MIN_PROMPT_TOKENS, UNMEASURED_DEFER_MIN_PROMPT_TOKENS, SLOWER_PLACEMENT_*), packages/backend/src/modules/inference/inference-router.service.ts (loadsIntoSystemRam, engineWouldMakeRoom). Checked against v0.3.16 (cf016585) and dev (20c8635c), where these files are identical. -->

## Required configuration

- **Tailscale** must already be connected on every Hub that will participate (see [`private-vpn.md`](private-vpn.md)) — Hub Pool has no independent networking of its own.
- **`TAILSCALE_OAUTH_CLIENT_ID`** / **`TAILSCALE_OAUTH_CLIENT_SECRET`**: **optional.** An OAuth client from the Tailscale admin console with the `devices:core:read` scope, set on whichever Hub(s) should be able to enumerate the *whole tailnet* at once. It is one of three candidate directories and the only one that needs a credential: a tailnet-connected Hub already names the peers its own Tailscale daemon can see, and a registered Hub already names the Hubs on your CI account. It is no longer required to find a peer — `cihub pool probe <address>` (below) adds one by address with no credential at all — and it was never required for pairing or for serving traffic. Keep it when a pool spans several networks, which is where enumerating the tailnet earns its keep and where an address on one LAN tells you nothing about a node on another. When the credential is set, the Hub also checks the name on an incoming pairing request against the tailnet's device list. A client saved under **Separate addresses for VPN apps** (Settings → Network) is used for both in place of these variables. With none saved, that feature uses these variables, and it writes to the tailnet, so it needs a client with write access.
- **The desktop app and `.env`.** The desktop app rewrites the Hub's `.env` from a fixed list of keys each time it starts the Hub, and keeps no other lines. The variables on this page, including the two Tailscale OAuth variables, are not in that list, so on the desktop app they do not survive a launch. The switches under **Settings → Network → Hub Pool** are stored separately and are not affected.
- **`HUB_POOL_USER_DISABLED=true`**: explicit opt-out. Forces this Hub to behave as if it had no connected peers (requests are served by this node's own engines only), makes it stop answering peer capability probes so paired Hubs naturally mark it unreachable, and makes it refuse new inbound pairing requests. Existing pairings are preserved: paired Hubs keep polling an unreachable peer, so within one poll of the flag being removed the pairing is back to `connected` on its own.
- **`HUB_POOL_OUTBOUND_DISABLED=true`** / **`HUB_POOL_INBOUND_DISABLED=true`**: the same kind of operator-of-the-box override for one direction only. Each overrides its persisted setting below and is reported separately by `GET /inference/pool/status`. Like the master flag, neither is projected into `.env` by `generateSystemEnvFile`.
- **`HUB_POOL_MAX_PROMPT_TOKENS=<tokens>`**: this node's [prompt ceiling](#prompt-ceilings), overriding the persisted `poolMaxPromptTokens`. A value outside 1024–1048576, or not a whole number, is ignored rather than guessed at. `GET /inference/pool/status` reports `localNode.maxPromptTokensSetBy: "env"` while it is in force. Not projected into `.env` by `generateSystemEnvFile`.
- **`HUB_POOL_THROUGHPUT_PLACEMENT=off`** (or `0`, `false`): stop [measured throughput](#throughput-aware-placement) from reordering candidates. This node keeps measuring, reporting and advertising, so turning it back on needs no warm-up. Read per request.
- **`HUB_POOL_CONTENTION_PLACEMENT=off`** (or `0`, `false`): stop [local engine contention](#local-engine-contention) from moving this node's engine behind peers. Read per request.
- **`HUB_POOL_SLOWER_PLACEMENT_RATIO=<n>`** / **`HUB_POOL_SLOWER_PLACEMENT_FLOOR_MS=<ms>`**: how much slower the node about to go first must be predicted to be before a [much faster one](#much-slower-than-a-node-as-free) goes ahead of it. Defaults 3 and 20000. A ratio below 1, a negative floor, or anything that is not a number reads as the default; a very large ratio (1000) turns the rule off on its own, and `HUB_POOL_THROUGHPUT_PLACEMENT=off` turns it off with the rest. Read per request.
- **`HUB_POOL_FIRST_BYTE_TIMEOUT_MS`**, **`HUB_POOL_MIN_PREFILL_TOKENS_PER_SEC`**, **`HUB_POOL_COMPLETION_TIMEOUT_MS`**, **`HUB_POOL_LAST_LOCAL_BUDGET_FACTOR`**: how long the Hub waits on one candidate before it moves to the next. Defaults 300000, 50, 300000, and 4. They are read when the Hub starts. See [Placement order, step by step](#placement-order-step-by-step).
- **`HUB_INFERENCE_TAILNET_AUTH`**: whether a caller on the tailnet needs an `inference` API key on the app-facing routes, `/api/inference/v1/*` and `/api/inference/pool/*`. By default (`require-key`, and any value other than `trust`) a tailnet caller presents a key made with `cihub api-key create --scope inference`, as a caller through the public tunnel must. Setting `HUB_INFERENCE_TAILNET_AUTH=trust` in the Hub's environment admits a caller on a tailnet address without a key, so a device that can reach the Hub there can run inference on this Hub and on its paired peers. Hub-to-Hub forwarding and containers on the Hub are not affected. Use Tailscale ACLs to limit who can reach the Hub at all. See [What guards what](#what-guards-what).
- **`HUB_INFERENCE_LAN_AUTH`**: whether a device on the LAN needs an `inference` API key on the same routes. By default (`require-key`, and any value other than `trust`) it does, and only the Hub's own networks are inside. `HUB_INFERENCE_LAN_AUTH=trust` admits every private address without a key, so every device on the network can spend this Hub's GPUs.
- **`HUB_ORG_ACCESS=off`** (or `0`, `false`): stop [organization access](#organization-access) from issuing pool keys. Keys already issued keep working until they are deleted or expire. Read per request.

## Operator settings

Persisted in `settings.json` and editable over `GET`/`PATCH /api/inference/pool/settings`. Most of them take effect on the next request or poll, with no restart and no app recreated, because the value is read on the Hub's own path rather than injected into an app's environment. Three differ. Changing `poolEnabled` or `poolOutboundEnabled` asks for a refresh of the AI apps' environment, which can restart them, because an app is handed its chat model from what the pool serves. `poolRouteAppsAlways` reaches an app the next time its environment is generated.

| Setting | Default | Range | What it does |
|---|---|---|---|
| `poolEnabled` | `true` | — | The in-product master kill switch, same effect as the env flag above. |
| `poolOutboundEnabled` | `true` | — | Whether this Hub may **send** work to peers. Off: candidate selection is local-only and a model this node cannot serve fails here with the usual 502 rather than being shipped out. |
| `poolInboundEnabled` | `true` | — | Whether this Hub may **serve** peers' work. Off: peers see a healthy node advertising an empty inventory and `acceptingWork: false`, and route elsewhere; this Hub keeps using them. |
| `poolLocalAffinity` | `1` | 0–20 | Queued-request head start the local node gets over a peer. `0` ranks purely by queue depth — with local still taking an *exact* tie, since serving here costs no hop and reuses a warm cache; higher values make handoff rarer (stickier to local). |
| `poolHealthPollSeconds` | `30` | 10–300 | Seconds between peer capability probes. Also sets how long a peer's snapshot stays trusted — three polls — so slowing the cadence does not silently mark every peer stale. |
| `poolPins` | `[]` | — | Operator routing pins — see [Manual routing pins](#manual-routing-pins). Written through `POST`/`DELETE /api/inference/pool/pins`, not through this PATCH. Empty means the ranker alone decides. |
| `poolRequireSignedPeers` | `false` | — | Refuse the legacy bearer-token path outright, on the inbound guard **and** the outbound client. **Default false on purpose:** setting it while any peer has not finished the bearer→signed upgrade takes both directions of that pairing down. Flip it only once every peer reports `authMode: signed` — `cihub pool status` names the ones that do not, and says when the switch has become safe. A peer reports `signed` only after this Hub has seen it sign a request with its pinned key. `cihub pool require-signed` sets it and refuses while a paired peer is still on the bearer path, and also while this Hub's own identity cannot sign. `cihub pool allow-bearer` clears it. The Settings page has no switch for it. |
| `poolShareContainerStats` | `true` | — | Publish this node's aggregate container counts and resource totals to paired peers — counts and totals only, never a container name. **Default on**, so an upgraded Hub starts reporting to the peers its operator already approved; off omits the key entirely, which reads on the far side as "not reported" and never as an idle machine. See [Container counts](#container-counts-what-the-rest-of-the-fleet-is-running). |
| `poolPressureWeight` | `0` | 0–3 | How heavily the 0–3 GPU-pressure band counts in ranking. `0` (the default) removes it from the comparator entirely, so ranking is byte-identical to the build before pressure existed; `1` is `pending + pressure`, which is what lets the pool move work off a node whose queue is empty but whose GPU is busy. See [GPU pressure](#gpu-pressure-a-second-load-signal-amd-only-and-off-by-default). |
| `poolMaxPromptTokens` | `null` | 1024–1048576, or `null` | The largest estimated prompt this node should serve for the pool while another node can take it. `null` (the default) is no ceiling. `HUB_POOL_MAX_PROMPT_TOKENS` in the environment overrides it. See [Prompt ceilings](#prompt-ceilings). |
| `poolProbeSnapshotTtlMs` | `0` | 0–300000 | How long, in milliseconds, a local engine's health answer is reused for placement before a pooled request triggers a fresh probe behind itself. `0` (the default) probes every local engine live on every request, which is the pre-snapshot build, stall included; `10000` is the value the snapshot is being validated at. See [Placement reads a snapshot](#placement-reads-a-snapshot-not-a-live-probe). |
| `poolPrefixAffinityMaxInFlight` | `0` | 0–20 | The queue depth up to which the node and engine that last served a session's prompt prefix are preferred for its next call, counting the request being placed. `0` (the default) turns affinity off — no prefix is hashed or remembered and ranking is byte-identical to the pre-affinity build; `2` is the value it is being validated at. See [Prefix affinity](#prefix-affinity). |
| `poolSlotAwareness` | `0` | 0–1 | Whether an Ollama candidate whose queue already fills the slots its node stated (`inferenceOllamaSlots`) is placed behind every candidate that still has a free one. `0` (the default) keeps slot counts out of ranking entirely — byte-identical to the pre-slots build; `1` is on. A node that states no slot count is ranked as before either way. See [Slot-aware placement](#slot-aware-placement). |
| `poolPrefixAffinityMargin` | `0` | 0–10 | Widens the prefix-affinity limit when the whole fleet is busy. No effect while `poolPrefixAffinityMaxInFlight` is `0`. See [Prefix affinity](#prefix-affinity). |
| `poolRouteAppsAlways` | `true` | — | Hands every app this Hub's own pool proxy as its inference URL even when no peer is paired. Off, with no peer connected: apps keep a decode or encode endpoint the operator set. This Hub's own engines are behind the proxy either way. It reaches an app the next time its environment is generated. The Settings page has no switch for it. See [Routing](#how-it-fits-together). |
| `poolMdnsEnabled` | `false` | — | LAN discovery over multicast DNS. On: while pooling is on, this Hub listens on UDP port 5353, announces itself, and lists the Hubs it hears as unverified rows that cannot be paired from the UI. It reaches other machines only when the Hub runs on host networking, because on the default Docker bridge network it reaches only containers on the same Docker networks. Takes effect without a restart. Settings → Network → Hub Pool has a switch for it. |

## Manual routing pins

An operator preference for where a model runs: `cihub pool pin core-1.example-tailnet.ts.net --model llama3.2:3b`, `cihub pool pin local`, or the Routing pins block in Settings → Network → Hub Pool. Stored in `settings.json` alongside the settings above — **no table, no migration** — so a pin takes effect on the next pooled request with no restart and costs no query on the inference path.

**A pin reorders; it never forces.** `prefer` is the only mode. The pinned node's candidates are moved to the front of the list the ranker already produced, and every other candidate stays behind them in ranked order, so failover is exactly what it was. Three things follow:

- A pin **cannot resurrect** a node the pool excluded: an unreachable or disabled peer, a peer that answered 401/403 and had its cached capabilities dropped, a peer that says `acceptingWork: false`, or a local backend caught unable to serve the model. The pin filters a finished list.
- A pin whose target has no candidate is a **silent no-op** — the request routes exactly as it would unpinned. That covers a pinned node that is down, and one that was unpaired while the pin still named it (the pin is left in place and simply stops matching).
- A pin can never make inference fail. The 502 for a model nothing can serve names the pin, and says in the same breath that a pin is not what caused it.

Scopes: one pin per model, plus one pool-wide default. A model pin wins over the default and they never stack. A pin matches a request the way candidate matching reads the engine inventory: `name` and `name:latest` are one model, so a pin on either spelling applies to a request using either. Everything else is compared **verbatim and case-sensitively**, so a pin on `gemma3:270m` never applies to `gemma3:1b` or to `gemma3`.

Saving and removing find the pin the same way. The spelling given wins, otherwise the pin that folds to it. Saving `name:latest` replaces a pin stored as `name`, so one model doesn't end up with two pins. The stored spelling becomes the one you saved. Removing either spelling takes the pin away. Two pins already stored under the two spellings stay separate: each is touched only when named exactly, and a request follows the one spelled the way it is.

**A hard `require` mode was designed and cut.** With a default-scope `require` pin at a peer, every app still discovers *this* node's model list from the local-only listing routes and would then get an unfailoverable 502 for every model the peer lacks — embeddings included, since the embedding host points at the same pool URL. It also turns a peer outage into a first-byte-budget hang per request for the whole 90 s–15 min window before the unreachable threshold trips, while the pin still reads as healthy. Nothing anyone asked for needed it.

`GET /api/inference/pool/status` reports every pin with its target resolved to a node name and `targetAvailable` computed from the same predicates routing uses. It is the only place a pin that has quietly stopped applying is visible. `POST /api/inference/pool/pins` upserts one (there is no id: it finds the pin from `(scope, model)` by the rule above); `DELETE /api/inference/pool/pins?scope=model&model=<id>` removes it the same way, addressed by query because model ids contain `/` and `:`.

## Prompt ceilings

A per-node preference about prompt size: `cihub pool ceiling 16000` on a node, or
`PATCH /api/inference/pool/settings {"poolMaxPromptTokens": 16000}`. It exists for nodes that serve a
model on CPU, where prefill slows as the context grows. Measured on the fleet, 2026-09-17, on a node
serving `qwen3-coder:30b` on CPU: a 40 KB (~10.6k-token) streamed turn prefilled at ~123 tok/s and
answered in 103 s, while a 184 KB (~46k-token) turn produced no first byte inside its 922 s budget and
was cancelled. A GPU node served the same 184 KB turn in 268 s. Pins cannot express this: they are
`prefer`-only and do not look at the request.

**The estimate** is `bytes / 4` of the payload the proxy forwards — the same figure the first-byte
budget is sized from, so a request is never judged small for the ceiling and large for the deadline.

**Where it applies.** A node advertises its ceiling in `GET /capabilities` as `maxPromptTokens`, and
omits the key when it has none, which is also what every older build sends. The node an app called —
the entry node — ranks its candidates as usual. It then moves this node's own candidates behind the
rest if its ceiling is below the estimate, and does the same for any peer whose advertised ceiling is.
Both groups keep the ranker's order, and [pins](#manual-routing-pins) reorder within each group, so a
pin at an over-ceiling node cannot move a long prompt back to the front. Only chat and completion
routes are judged (`/v1/chat/completions`, `/v1/completions`, `/api/chat`, and `/api/generate`).
Embeddings are not: a batch is many short inputs, so its size says nothing about the prefill a
ceiling is for. Nor is the peer `POST /api/show` lookup, which ranks the same candidates to find a
node that can describe a model: it is answered from metadata already on disk in under 0.3 s whatever
its body says, so measuring that body would only walk past the node best placed to answer. That
exemption covers both prompt-size decisions — this ceiling and the
[measured-throughput placement](#throughput-aware-placement) below — because the lookup supplies no prompt
to judge at all.

**A ceiling never refuses work.** An over-ceiling node stays at the end of the failover order, so it
still serves the request when every node under its ceiling fails. When every candidate is over its
ceiling, nothing is moved at all. A slow answer beats a 502. The serving node does not check the
ceiling on inbound work for the same reason: only the entry node knows whether there was anywhere else
to send it. A peer on an older build does not read `maxPromptTokens` at all and routes as before.

**Seeing it.** `GET /api/inference/pool/status` reports `localNode.maxPromptTokens` (effective, env
override applied) with `localNode.maxPromptTokensSetBy` (`env`, `setting` or `null`), and
`peers[].maxPromptTokens`. Each routing-log entry carries `promptCeiling`: `null` when no candidate had
a ceiling, otherwise `{ estimatedTokens, excluded: [{ node, maxPromptTokens }], overridden }`, so "the
ceiling skipped that node" can be told apart from "the ranker preferred another". `excluded` lists the
nodes moved to the back. `overridden` is `true` when the request was placed on one of them anyway.
`cihub pool log` marks the requests the ceiling changed.

## Context caps: the window an app asks for is the window the engine runs

A per-node preference about the context window (`num_ctx`) the Hub hands its apps:
`cihub pool context-cap 16384` on a node (`clear` removes it), or across the fleet
`cihub fleet backends --ollama-context 16384 --execute`, which writes the engine's context and every
node's cap in one run — see
[`cihub pool context-cap`](./CLI.md#cihub-pool-context-cap). Over the API it is
`PATCH /api/user-settings {"inferenceMaxNumCtx": 16384}`, or `maxNumCtx` on
`PATCH /api/inference/preferences` (the route that can clear it). Absent (the default) is no cap. It
exists because the handout and the engine's runtime environment never knew about each other.

The Hub sizes `CI_LLM_NUM_CTX` (`HERMES_NUM_CTX` for Hermes) from the model's window and the memory
left after its weights, so an app never inherits Ollama's memory-based default of a full 262144
window. Ollama, meanwhile, runs the context its own environment sets — `OLLAMA_CONTEXT_LENGTH`,
written by [`cihub fleet backends --ollama-context`](./CLI.md#ollamas-runtime-environment-a-second-file-restarted-only-on-change)
next to `OLLAMA_NUM_PARALLEL` — and it multiplies that window by the parallel slots. A request whose
`num_ctx` differs from the window a model is loaded at reloads the model. Measured on core-2,
2026-09-20: Ollama ran `OLLAMA_NUM_PARALLEL=4` at `OLLAMA_CONTEXT_LENGTH=16384`, and its apps were
handed 65536. OpenClaw's first turn (44,340 prompt tokens) reloaded `qwen3-coder:30b` with a 65536
window: `ollama ps` went from 25 GB to 44 GB (four slots of 64k KV cache) over a ~40 s reload, and
every later request at another size — the harness's 16k default, Hermes — flipped it back, each flip
a full reload of a 30B model. On beta-red (10 GB VRAM) the same handout spilled the model to CPU.

**What the cap does.** Every handout is `min(model window, memory-sized recommendation, cap)`, on
both paths (`app.env` generation and `credentials.env`). Set the cap to the node's
`OLLAMA_CONTEXT_LENGTH` and every app asks for the window the engine already runs, so nothing
reloads. The cap wins over an app's declared floor: the floor is what the app would like, the cap is
what the engine serves without reloading, and handing out the floor anyway is the 44 GB reload
above. When a cap is below an app's floor the Hub logs a warning naming both (Hermes refuses to start
below 64000) — the fix is to raise `--ollama-context` and the cap together, or to keep that app off
that node. Changing the cap sweeps the AI apps whose env it changes, like every other inference
preference.

**Why it is a setting and not a probe.** Ollama's API does not expose `OLLAMA_CONTEXT_LENGTH`. The
`context_length` that `GET /api/ps` reports for a loaded model is whatever the last request asked
for — after one oversized handout it is the oversized value — so it cannot size a handout. The Hub
reads it to warn: when the local engine holds the chat model at a window other than the one being
handed out, the log says so, names both numbers, and points at the cap.

**Through the pool.** A node advertises its cap in `GET /capabilities` as `maxNumCtx`, omitting the
key when it has none, which is also what every older build sends. The entry node reads it twice.

*Placing a request*, a candidate takes it only if its cap is unset or at least the window the
request asks for. That window is `options.num_ctx` on the native Ollama dialect (`/api/chat`,
`/api/generate`, which both agents on the fleet send) and on a `/v1/chat/completions` request that
carries it (see [below](#v1-chat-at-the-window-it-names)). Otherwise it is the prompt estimate, the same
`bytes / 4` the [ceiling](#prompt-ceilings) judges: a request that carries no `num_ctx`, like any other
OpenAI-compatible `/v1` call, runs at the serving engine's own default window, which is exactly what
the cap records, and a prompt over that window is truncated there. A candidate capped below the
window is moved behind every candidate that can take it, the way a ceiling moves a node back: never
removed, so the request still has somewhere to go when every node that can take the window fails,
and when every candidate is capped below it nothing moves at all. The cap is the outermost split —
before the ceiling, then [slots](#slot-aware-placement), then throughput, then
[pins](#manual-routing-pins) within each group — because a node over its cap reloads or truncates
where a node over its ceiling is merely slow, and a pin at a capped node cannot bring a large window
back to the front. Only the chat and completion routes are
judged, as for the ceiling; embeddings and the peer `POST /api/show` lookup are not.

*Handing an app its window*, the entry node caps `CI_LLM_NUM_CTX` at the **largest cap among the
nodes that serve the chosen model** — and not at all when any of them advertises none, since that
node takes any window. A node that serves a different model does not count. It used to be the
smallest cap, "what fits everywhere", and on 2026-09-21 that let one small node cap the whole
fleet's agents: core-17, a 4×16384 batch node whose prompt ceiling already kept agent turns off it,
advertised 16384, and ci-hermes on core-2 — an uncapped agent-tier node serving `qwen3-coder:30b`
at 65536 — was handed `HERMES_NUM_CTX=16384`. Hermes refuses tool use below 64,000; set to 65536 by
hand, the same task succeeded in 54 s, served entirely on core-2. Now core-2 hands 65536, and the
placement rule above keeps that request off core-17 while anything else can take it. The direct
(peerless) path is unchanged: this node's own cap applies. A handout above this node's own cap is
not a reload here — the log says the pool places those requests on nodes whose cap can take the
window, and this node's engine serves them only on failover.

Because an uncapped node reads as "takes any window" in both rules, a peer on a build predating the
field, or one whose operator never set a cap, is where large windows go. Cap every node at its
engine's context (`cihub fleet backends --ollama-context N --execute` writes them all), and the
handout is bound by the largest of them. A peer on an older build routes and serves as before.

**Seeing it.** `GET /api/inference/pool/status` reports `localNode.maxNumCtx` and
`peers[].maxNumCtx`, and `GET /api/inference/pool/peers` carries `maxNumCtx` on each row too (`null`
for none, through the same clamp a handout reads, on both routes — never the raw jsonb, which the
peer writes).

`cihub pool status` shows this node's cap under **This node**, every peer's in the peer table's
`CONTEXT` column, and — once any node is capped — a **Context caps** block putting this node and
every connected peer side by side. `cihub pool peers` carries the same column. Three readings, and
they never share a cell: a **number** is the cap routing applies, **`none`** is a peer that answered
and named no cap, and **`?`** is a cap nobody here knows (a peer never probed, or a Hub predating the
field). An absent cap is never drawn as a number, and `none` is never drawn as `?` — the difference
is the whole finding, because `none` means "takes any window" to the two rules above while `?` means
nothing at all.

The block warns on two states, and they are different faults. **Caps that disagree** are reported
rather than failed: a batch-tier node capped low is deliberate and placement is built for it, but the
consequence — that it stops taking the fleet's agent traffic while passing every health check — is
invisible otherwise. **A node with no cap among capped ones** is the harder finding: it reads as
"takes any window" in both rules, so it collects exactly the windows its own `OLLAMA_CONTEXT_LENGTH`
may not run. `cihub pool doctor` decides the same question as check **F2**, and
`cihub fleet backends --backends ollama` (no flags, nothing written) prints every node's actual
`OLLAMA_CONTEXT_LENGTH` in one read-only pass.

Each routing-log entry carries `contextCap`: `null` when no
candidate had a cap, otherwise `{ numCtx, source, excluded: [{ node, maxNumCtx }], overridden }` —
`source` is `request` when the body carried `options.num_ctx` and `estimated` when the prompt estimate
stood in — so "its cap skipped that node" can be told apart from "the ranker preferred another".
`cihub pool log` marks the requests a cap changed. The handout log lines (`[InferenceEnvResolver]`,
`[AppCredentials]`) carry the warnings above.

**Sizing the engine.** Size `OLLAMA_CONTEXT_LENGTH` for the largest prompt the node's agents send —
OpenClaw's first turn on core-2 was 44k tokens, which does not fit a 16k window — and remember that
the KV cache is `OLLAMA_NUM_PARALLEL` times that window. A 30B at 4 × 64k is the 44 GB above;
4 × 16k is 25 GB. Then set the cap to the same number on that node — `cihub fleet backends
--ollama-context N --execute` does both on every node it manages.

### `/v1` chat at the window it names

Ollama's `/v1/chat/completions` handler copies a fixed list of OpenAI fields into the request
(stop, max_tokens, temperature, seed, the two penalties, top_p) and drops the rest, `options.num_ctx`
included. Its native `/api/chat` honours `options.num_ctx`. Companion Memory sends `options.num_ctx`
on `/v1` and Hermes sends it through `extra_body`, so both ran at the host's default window while
OpenClaw, on the native route, ran at the handout's. Every switch between the two reloaded the model
and dropped its prompt cache. On a CPU-only machine that cost minutes per turn (CI-Hub#2310).

So when a `/v1/chat/completions` request that names `options.num_ctx` goes to an Ollama engine, this
node's own or, on a peer running this build, the peer's, the Hub sends it to `/api/chat` with that
window and turns the answer back into OpenAI's shape: server-sent events with a role chunk, a finish
chunk, the usage chunk (when `stream_options.include_usage` asks for it) and `data: [DONE]`; one
`chat.completion` object for a non-streamed request; OpenAI's error body for any other status. The
mapping follows Ollama's own (`openai/openai.go` and `middleware/openai.go` at v0.40.15), so the app
sees what `/v1` would have sent, at the window it asked for. Only `num_ctx` is taken from `options`,
as `/v1` takes none. A request that carries something Ollama refuses on `/v1` (an image URL
instead of base64 data, tool arguments that are not a JSON object) goes to `/v1` as before and gets
Ollama's own answer. One difference: a stream Ollama ends with an error partway through ends with an
OpenAI `error` event here, where `/v1` sends an empty chunk. Other engines run the window they were
started with, so their `/v1` requests are never translated.

A chat completion that names no window goes to `/api/chat` too when `/v1` would reload its model.
Hermes names `num_ctx` on its main turns but not on side calls such as title generation, so on `/v1`
each side call reloaded the model at the engine's default and the next main turn reloaded it again.
On this node's own Ollama such a request runs at the window its model is already loaded at, when
`/api/ps` reports that window within 500 ms, the prompt estimate is at most half of it and the window
is above the cap this node states. At the cap `/v1` reloads nothing, so the request stays there. A
node that states no cap can't tell what `/v1` would have given the request, so there it may run at a
smaller window than before. Placement still counts it at the engine's default.

### `max_completion_tokens` on Ollama

OpenAI calls the output limit of a chat completion `max_completion_tokens` and deprecates
`max_tokens`. Ollama reads only `max_tokens`
([ollama/ollama#7125](https://github.com/ollama/ollama/issues/7125)), so a request that sent the new
name ran with no limit: on Ollama 0.40.21, a limit of 16 tokens produced 6,814 over 139 seconds.

The Hub copies a positive integer `max_completion_tokens` into `max_tokens` before a chat completion
reaches Ollama, whether it goes to `/v1` or to `/api/chat`, and also on a Hub with no peers, where
`/api/inference/v1/chat/completions` skips the pool. If a request sends both fields,
`max_completion_tokens` wins, as it does on vLLM and llama.cpp, so the limit doesn't depend on which
engine serves the request. The Hub changes nothing else: any other value (`0`, a negative number, a
fraction, or a string) stays ignored by Ollama, and a request for another engine goes as it came. For
a request that a peer serves, the peer's Hub applies the limit, so the peer needs a build that does.

## Slot-aware placement

A per-node statement of how many requests the node's engine runs at once, and a pool knob that
reads it. The statement describes Ollama (`OLLAMA_NUM_PARALLEL`). You make it with `cihub pool slots 4` on a node (`clear` withdraws it), or across the
fleet `cihub fleet backends --ollama-parallel 4 --ollama-context 32768 --ollama-keep-alive 24h
--execute`, which writes the daemon's `OLLAMA_NUM_PARALLEL` and every node's statement in one run —
passed with the node's other runtime flags, never alone, because the runtime drop-in is rendered
whole from the flags on the command line (see [the recipe below](#slot-aware-placement-recipe) and
[`cihub pool slots`](./CLI.md#cihub-pool-slots)). Over the API it is
`PATCH /api/user-settings {"inferenceOllamaSlots": 4}`, or `ollamaSlots` on
`PATCH /api/inference/preferences` (the route that can clear it). Absent (the default) is not
stated. The knob is `poolSlotAwareness` — `0` off, `1` on — in the table above.

**Why.** The pool ranks candidates by queue depth, and a queue of two means the same thing on every
node. It does not: Ollama serves `OLLAMA_NUM_PARALLEL` requests concurrently and queues the rest
behind them, so two in flight on a 2-slot node is a full engine and two on a 4-slot node is half of
one. Measured 2026-09-21 (fleet-qa B5 cell, 4-way bursts), after the batch-tier nodes were moved to
`OLLAMA_NUM_PARALLEL=2`: those nodes queued requests behind Ollama for 5–10 s to the first token —
beta-max went from 0.47 s to 9.0 s — while 4-slot nodes sat idle, and the fleet aggregate at c=4
fell 14 % on the direct arm and 16 % through the pool. Putting the two nodes back at 4 slots
recovered it (pooled c=4 352 → 427 tok/s). Slots, not context, set short-prompt concurrency, and
the pool could not see them.

**What it does.** With the knob on, each Ollama candidate's known queue depth — the figure the
ranker sorted on: this node's own counter for a local candidate; for a peer what this Hub has forwarded it and not
finished reading back, plus what its last health poll reported beyond this Hub's own forwards of
that moment, or the neutral assumed load when its snapshot is stale — is compared against the slot count its node stated. A candidate at
or over its slots is **demoted** behind every candidate that still has a free slot. The rules are
the prompt ceiling's and the throughput placement's, because the risk is the same:

- **Unstated is neither full nor free.** A node that states no slot count — an older build, or an
  operator who never set one — and a candidate on any engine whose concurrency is not a slot count
  (every engine but Ollama) keep their place.
- **Demoted, never removed.** Failover still reaches a full node when every free one fails, and the
  routing log then says the demotion was overridden rather than claiming the node was skipped.
- **All full means nothing moves.** When every candidate's slots are full the ranker's order stands.
- It is judged on every route that takes a slot, body or not: `OLLAMA_NUM_PARALLEL` queues an
  embedding exactly as it queues a turn. The peer `POST /api/show` lookup is the one exemption, as it
  is for the [prompt ceiling](#prompt-ceilings): it occupies no slot — the daemon answers it from
  metadata on disk, busy or not — so a full node the ranker chose is still asked first.

In the ranking order it sits inside the [context cap](#context-caps-the-window-an-app-asks-for-is-the-window-the-engine-runs)
and [prompt ceiling](#prompt-ceilings) splits — both are operator statements, this is an inference
about a queue — and outside
[throughput](#throughput-aware-placement), because a full engine queues the request whole where a
slow one merely reads it slowly; a [pin](#manual-routing-pins) is applied last, within each group,
so a pin at a full node cannot put it back in front of a free one. The Hub counts in flight per
node, not per engine, so on a node whose vLLM is busy the Ollama candidate can be demoted early —
a conservative error, and one the routing log shows.

**Off by default**, for the same reason as `poolPrefixAffinityMaxInFlight`, `poolProbeSnapshotTtlMs`
and `poolPressureWeight`: at `0` no slot count is read and a node that takes this image with its
settings untouched ranks byte for byte as before, so it is a valid control for the one node where
the knob is on. The statement is safe to make fleet-wide first — a peer with the knob off ignores
it — so the canary is the knob alone.

<a id="slot-aware-placement-recipe"></a>
**Recipe.** Three steps, in this order:

1. **Update every Hub first.** `--ollama-parallel`'s Hub half writes `inferenceOllamaSlots` through
   `/api/inference/preferences`, and a Hub that predates this build has no such key: its `hub` line
   comes back `failed — this Hub's build predates the slot count … update it first`, the drop-in
   on that node has already been applied, and the node ends the run with a daemon at 4 slots and a
   Hub stating nothing. Roll the Hubs before the daemons:

   ```bash
   cihub fleet update --hub --execute                                            # to a build that carries inferenceOllamaSlots
   ```

2. **State the slots with the node's whole runtime set.** The runtime drop-in
   (`zzzzz-cihub-runtime.conf`) is rendered whole from the flags on the command line, and a key you
   did not pass is not in it: a bare `--ollama-parallel 4 --execute` would rewrite the file with
   `OLLAMA_NUM_PARALLEL` alone and **drop `OLLAMA_KEEP_ALIVE` and `OLLAMA_CONTEXT_LENGTH`** (and every
   other runtime key the node carries) on every node, then restart each daemon to make it so. Pass
   every runtime value the node runs, and run it once per tier with that tier's values — the fleet's
   tiers differ in slots and context, and one command line cannot describe two of them:

   ```bash
   # the 4-slot / 32k tier (beta-max, ci): slots, context and keep-alive on one line — one run per tier
   cihub fleet backends --backends ollama --nodes beta-max,ci \
     --ollama-parallel 4 --ollama-context 32768 --ollama-keep-alive 24h --execute
   ```

   The dry run (no `--execute`) prints `runtime: would write zzzzz-cihub-runtime.conf with
   OLLAMA_NUM_PARALLEL=4 OLLAMA_KEEP_ALIVE=24h OLLAMA_CONTEXT_LENGTH=32768 …` — exactly the keys
   the file will carry. A key the node runs today that is missing from that line is one the run
   removes; read it before applying. `--ollama-igpu on` belongs on the line too where a node sets
   it.

3. **Turn the knob on, on one node:**

   ```bash
   curl -X PATCH .../api/inference/pool/settings -d '{"poolSlotAwareness": 1}'     # on the canary only
   ```

Then compare the canary's first-token wait under a 4-way burst against a node still at `0`, and
flip the default once the fleet has seen it.

**Seeing it.** `GET /api/inference/pool/status` reports `localNode.ollamaSlots` and
`peers[].ollamaSlots` (`null` for not stated, through the same clamp the ranker reads with);
`cihub pool status` shows this node's under **This node** with whether the knob is on here. Each
routing-log entry carries `slots` next to `promptCeiling`: `null` when the knob is off or no
candidate stated a count, otherwise the demoted nodes with their queue depth and slots, and
`overridden` when the request was placed on one of them anyway. `cihub pool log` prints a
`↳ moved <node> (2 in flight, 2 slots) behind nodes with a free slot` line on the rows a full engine
was moved on, and `↳ placed anyway with every slot full on …` when the request landed on one
regardless; a row where every candidate had a free slot gets no line.

Only Ollama candidates are judged against a slot count. The other engines the pool places work on (vLLM, Lemonade, oMLX, and LocalAI) keep their place, and the pool has no llama-server engine of its own.

## Throughput-aware placement

The automatic counterpart to a prompt ceiling. The ranker weighs queue depth and hardware tier, and
neither tells a GPU node from one serving the same model on CPU. For a long prompt that is the whole
difference. Measured on the fleet, 2026-09-17, with `qwen3-coder:30b`: core-6 (GPU) prefilled a 184 KB
(~48k-token) streamed turn at ~496 tok/s and answered in 268 s. fzzy (CPU, `size_vram` 0) read a
10.6k-token turn at ~123 tok/s, but produced no first byte for a ~46k-token turn inside its 922 s
budget, because CPU attention cost grows with the context. Earlier, `qwen3.6:27b` prefilled at
~300 tok/s on GPU nodes and at 27–37 tok/s on fzzy and core-7.

**What is measured.** Every chat or completion request an engine serves (the routes a ceiling judges)
is timed per node, engine, and model, both on the entry node and on the node that serves it:

- **Prefill.** The engine's own prompt-evaluation time when it reports one (Ollama's native
  `prompt_eval_duration`, llama.cpp's `timings.prompt_ms`), which leaves out the model load and the
  queue. Otherwise, for a streamed request, the wait for the first byte. A non-streamed request without
  engine timings gives no prefill sample, because its wait was the whole generation.
- **Cache hits are not reads.** When the engine says how much of the prompt it took from its prompt
  cache (Ollama's native `prompt_eval_cached_count`, llama.cpp's `timings.cache_n`, or
  `usage.prompt_tokens_details.cached_tokens` on an OpenAI-compatible route, Ollama's `/v1` included),
  a turn is timed on the part of the prompt it read, and a turn that read fewer than 1,024 tokens
  itself gives no prefill sample. Timed against the whole prompt, a cache hit reads as hundreds of
  thousands of tokens a second: Ollama 0.34.4 read a repeated 7,615-token prompt in 2,735 ms and then in
  19 ms, reporting the same `prompt_eval_count` both times, so that count alone cannot tell the two
  apart. A node whose only samples were cache hits would otherwise be taken for one that reads cold
  prompts that fast. The part read is the engine's own count of read against reused tokens; the pool's
  `bytes / 4` estimate was 5,033 for that same prompt, so it is not what the part is judged against.
  An engine that does not report its cache is timed as before.
- **Appends are reads.** Most agent turns append a few hundred to a few thousand tokens to a history
  the engine holds, and a new session of the same agent shares its system and tool prefix. On the same
  Ollama 0.34.4, a turn appended to an 11,820-token history read 1,484 tokens in 427 ms. That is a rate
  for the hardware at that context, so it counts. It errs slow, because the tokens read are the end of
  the prompt, where attention costs the most per token, and a turn timed to its first byte carries the
  hop and the first token too; slow is the safe side, since it can only make a CPU node look slower.
  Dropping appends, as a rule that wanted half the prompt read did, left a GPU node serving a long
  session with nothing recorded. Two hours on it was unmeasured, and a new large turn went to a CPU
  node whose cold reads were recent: the core-7 placement [the much-faster rule](#much-slower-than-a-node-as-free)
  is there to undo. Under 1,024 tokens read, a turn times fixed costs rather than the hardware (the
  repeated prompt above read 1 token), so a node whose turns all read that little, such as a session of
  one-line messages on a warm cache, still records nothing, and once its older evidence is forgotten it
  gives way for a large turn as any unmeasured node does.
- **Missed deadlines.** A streamed request that ran out of its first-byte budget with no answer is
  recorded as "at least this slow". It carries no usage frame, and it is the failure placement exists
  to stop repeating.
- **Decode.** The engine's own generation time, or the stream from the first byte to the end. It is
  reported, not ranked on.

Rates are in the pool's own token estimate, `bytes / 4` of the forwarded body, because that is the unit
the budget is sized in. A sample is taken only when the node had nothing else in flight, as far as this
node can tell, so a queue is never recorded as slow hardware. Prompts under 4096 estimated tokens are
neither measured nor judged: their wait is mostly fixed cost, and the 300 s minimum budget is missed
only below ~14 tok/s.

**How it is kept.** Evidence sits in prompt-size bands that double from 4096 tokens. A band applies to
prompts of that size and larger, never smaller, because prefill only gets slower as the prompt grows.
Most agent turns share a cached prefix with the turn before and reach their first byte in seconds, so
averaging them in would make a CPU node look fast between the cold turns that time out. So slower
evidence replaces a band at once. A faster sample is kept beside it and takes over only as the slow
evidence decays: it holds for 30 minutes, then halves every 30 minutes. Everything is forgotten after
2 hours, which is also how a demoted node gets tried again. All of it is in memory, so a restart
forgets it.

**Predicting a prompt larger than anything measured.** Attention is quadratic in the prompt, so the
cost per token rises with the context: on a CPU-served model that is the dominant term, and on a GPU
one it is nearly invisible. Both halves are on this fleet. fzzy's per-token cost more than doubled
between 10.6k and 46k tokens; beta-max's `qwen3.6:27b` fell only from 192 to 157 tok/s across 47k.
So a measurement is read forward to a larger prompt at `min(N / measured, 3)` times its per-token
cost — the physical worst case, refusing to extrapolate more than threefold however much longer the
prompt is. Only the measurement nearest the requested size is read forward, and never past the
slowest reading at or below that size, which is a bound rather than a guess: a node already that slow
on a shorter prompt cannot be faster on a longer one.

The line this draws: a node is demoted for a much longer prompt when it was measured below about
150 tok/s, three times the 50 tok/s floor the budget is sized from. Every GPU node measured on this
fleet is above it (157–496 tok/s, and higher at the shorter prompts a reading is taken from), and
every CPU-served one is below. This is what places the first long turn correctly instead of learning
it from a missed deadline, and it is also the part most likely to be wrong on hardware unlike this
fleet's: `HUB_POOL_THROUGHPUT_PLACEMENT=off` turns the reordering off, and the routing log names the
size every prediction was read forward from.

**Where it applies.** The entry node predicts each candidate's time to a first byte from the slowest
applicable evidence: what it timed itself, and what the peer advertises in `GET /capabilities` as
`throughput` (omitted when nothing has been timed, as on every older build). It takes the slower of
the two, so a peer cannot advertise its way out of a deadline this node watched it miss. A candidate
predicted to take longer than the request's budget moves behind every candidate that is not. The
rules are a ceiling's:

- **Unmeasured is not known to be fast.** For a prompt under 6144 estimated tokens, a peer with no
  applicable evidence keeps its place, which is how it gets measured. For a larger prompt, if a
  candidate in its group with the same ranker score is measured to meet the budget, the unmeasured
  peer moves behind it. A peer that advertises `hardwareTier` `cpu-only` or `insufficient` also moves
  behind the other unmeasured peers with that score. An unmeasured peer still ranks ahead of a node
  measured too slow, and when no candidate is measured to meet the budget nothing moves. On the
  fleet, 2026-09-29, a 7,731-token turn went to core-7, which nothing had timed, and waited 169.8 s
  for a first byte while measured GPU peers, as idle as core-7, were predicted at ~32–36 s. A GPU
  tier is not read as fast: core-7 advertised `high` in the fleet capture of 2026-09-27, but its
  Ollama reads prompts on CPU.
- **Never behind a busier node.** Queue depth stays the ranker's first key: an unmeasured peer moves
  behind a measured one only when the ranker scored the two the same, and it stays ahead of every
  busier node. On this fleet's `-np 1` engines each queued request is a whole turn, ~300 s for a
  large one, which is as long as the CPU read this guards against. So a measured node with a queue
  does not hold back idle unmeasured peers, and a burst of large turns spreads over the pool by queue
  depth. Nor does this node's own engine hold peers back while it is generating another model, or
  this model at another window: [contention](#local-engine-contention) is about to move it behind
  them, unless [prefix affinity](#prefix-affinity) holds it. A measurement is a rate, not a health
  check: an engine answering in garbage reaches its first byte as fast as a sound one and counts as
  measured, so this rule is also what limits such an engine to the ranker's ties.
- **Some candidates keep their place unmeasured.** This node's own engine does, because its evidence
  is forgotten on every restart while the engine's prefix cache is not. So do the engine
  [prefix affinity](#prefix-affinity) holds, where the session's prefix is warm, and a
  [pinned](#manual-routing-pins) peer, because a pin is a statement and unmeasured is only a prior.
- **Demoted or deferred, never removed.** A slow or unmeasured node stays in the failover order and
  still serves the request when every node ahead of it fails.
- **All slow means nothing moves.** When every candidate is predicted to miss, the ranker's order
  stands.
- **Ceilings stay outside.** A ceiling is an operator's statement and a measurement is an inference,
  so throughput reorders within each ceiling group. [Pins](#manual-routing-pins) then reorder within
  each resulting group, so a pin at a node measured too slow does not bring a long prompt back to it.

**Seeing it.** `GET /api/inference/pool/status` reports `localNode.throughput`, this node's own
estimates and exactly what it advertises, and `peers[].throughput` as `{ observed, advertised }`: what
this node timed, and the peer's report after the validation and ageing routing applies. Each estimate
lists its prefill bands (`fromTokens`, `promptTokens`, `tokensPerSec`, `deadline`, `ageMs`) and its
`decode` rate. Each routing-log entry carries `throughput`: `null` when no candidate had applicable
evidence, otherwise `{ estimatedTokens, budgetMs, estimates: [{ node, backend, tokensPerSec,
fromPromptTokens, extrapolated, predictedMs, source, deadline, slow }], unmeasured: [{ node, backend,
prior }], slowerDemoted: [{ node, backend, predictedMs, inFlight, fasterNode, fasterBackend, fasterMs,
fasterInFlight }], overridden }`. `tokensPerSec` is the rate as measured, at `fromPromptTokens`, so it
can be compared with an engine's own log; `predictedMs` includes the growth factor when
`extrapolated` is true. `unmeasured` lists the peers that moved behind a node measured to meet the
budget and scored the same, with the `prior` each was judged on (`unknown` or `cpu-only`). It is
empty when none moved, including every prompt small enough to explore with. `slowerDemoted` lists
each node that was about to go first and went behind a [much faster one](#much-slower-than-a-node-as-free),
in the order the moves were made, naming the first node that went ahead of it; it is empty when none
moved. `overridden` is `true` when the request was placed on a `slow` node anyway.
`cihub pool status` lists measured speed per node, and `cihub pool log` marks the requests that a
measurement, or the lack of one, moved.

### Much slower than a node as free

Meeting the budget is a low bar. The budget is sized from a 50 tok/s floor so that a GPU node reading
a large prompt is never mistaken for a dead one, and a CPU node can clear it too. On the fleet re-bank
of 2026-09-30 (core-2 entering, 15 leaves), a 35,809-token OpenClaw turn went to core-7, which reads
on CPU, at a predicted 162,910 ms. beta-1 was predicted at 22,080 ms, beta-max at 34,651 ms and
beta-red at 38,973 ms, and all four were idle. A 14.5k-token Hermes turn, with this node's engine moved
aside for [contention](#local-engine-contention), also went to core-7: predicted at 54,854 ms, it took
57 s to its first byte, where beta-1 was predicted at 8,959 ms.

So after every other step, including contention and the pin, the entry node looks at the node each
group would try first. If another node in that group is predicted to answer at least **3 times** as
fast and at least **20 s** sooner (`HUB_POOL_SLOWER_PLACEMENT_RATIO`,
`HUB_POOL_SLOWER_PLACEMENT_FLOOR_MS`), and has **no more requests** in flight (or **one more**, on a
node that advertises a slot free for it), it goes ahead.
Every node that qualifies goes ahead, in the ranker's order, and the new first node is then judged the
same way. For the OpenClaw turn that is beta-max, beta-red, beta-1, then core-7: beta-max at ~35 s is
not three times beta-1's ~22 s, so the ranker's order among the GPU nodes stands. GPU nodes on this
fleet measured 157–496 tok/s and CPU-served ones 27–45, so a CPU read is 3.5–18 times a GPU one, while
two GPU nodes are three times apart only at the ends of their range. The floor keeps a turn where the
ranker put it when the gap is seconds: a prediction is of a cold read, and a turn that shares its
prefix with the last one answers in seconds on the node that read it. The one-request margin lets the
rule act when the ranker put the CPU node first because the faster node had a single request in
flight, and only when the faster node advertises more slots (`ollamaSlots`) than it has requests in
flight, so the turn runs beside that request rather than behind it. This is read whether or not
[slot awareness](#slot-aware-placement) is on. A node that states no slot count, or whose slots are
full, goes ahead only when it has no more in flight than the node it passes: on a `-np 1` engine a
request in flight can be a whole turn, and without this two large turns in a row would both go to the
one fast node, the second queued behind the first, while the slower node sat idle. A free slot is only
as good as the statement: `ollamaSlots` is what the operator says the daemon runs, and Ollama 0.34
forces a single slot for some model lineages whatever `OLLAMA_NUM_PARALLEL` says. On a node stated at
four slots serving such a model, one request in flight reads as a slot free, and the turn can still
wait behind a whole turn. [Slot-aware placement](#slot-aware-placement) reads the same statement and
has the same limit.

The margin is counted from the node the ranker put first, and from the node being passed when that
one is idler. It is not counted afresh from each node a move puts first: then one move could put a node
one request busier first, the next a node two busier, and so on.

The list is also the failover walk: when the first node fails, the request goes to the next. Judging
only the first left the node it displaced second, ahead of every node the rule had passed over for
being busier, so a node predicted much slower than another stayed ahead of it in the walk. So the rest
of the list is judged the same way, from the node the ranker put first of it, with the same ratio,
floor and margin; those moves are not in `slowerDemoted`, which names the node that goes first. A
first node that nothing has measured, or that a pin or prefix affinity holds, leaves the whole walk as
the ranker ordered it.

The limits:

- **Measured on both sides.** Both nodes need a prediction, measured here or advertised, and the
  faster one's must not be a missed deadline, which is only a lower bound. A group led by a node
  nothing has measured is left alone, and an unmeasured node is never moved ahead: how those give
  way is the deferral above. A node whose only turns read fewer than 1,024 tokens is unmeasured, when
  its engine reports its cache (see **Cache hits are not reads** above), so cache hits never make a
  node the faster one. A node serving an agent session's appends stays measured at the rate it read
  them, which errs slow.
- **Large prompts only.** Below 6144 estimated tokens nothing moves, so the smaller prompts keep
  reaching a node measured slow. That is how a node whose engine has moved onto its GPU gets measured
  fast again.
- **Never past a statement or a held prefix.** A [pinned](#manual-routing-pins) node, and the engine
  [prefix affinity](#prefix-affinity) holds, keep the front. A local engine that contention moved
  behind the peers is never brought back ahead of them.
- **Within a group.** A node over its cap or ceiling, one whose slots are full, and one predicted to
  miss the budget are in other groups and are never brought forward. When every node is predicted to
  miss, nothing moves.
- **Never toward a withheld engine.** An engine withheld for answering with bad output (see **A 200
  that is not an answer** under [How it fits together](#how-it-fits-together)) goes behind every other
  candidate after this step. So the node judged first is the first one not withheld, and a withheld
  engine is never brought forward, however fast it reads a prompt: a degenerate engine reaches its
  first byte as fast as a sound one. A model a node has been unable to serve is not a candidate at all.

## Local engine contention

Queue depth counts requests, not what they are for. A request placed on a local Ollama that is
generating for work the request cannot join waits, or runs slower, in ways the ranker cannot see:

- **Another model's turn.** Ollama loads the requested model beside the running one if memory
  allows, and the two then share the engine. Otherwise it evicts, and it does not evict a runner until
  that runner's request finishes.
- **The same model at another window.** `num_ctx` is a load parameter, so Ollama waits for the
  running requests to finish and then reloads the model at the new window. A request with no
  `num_ctx` runs at the engine's default, `OLLAMA_CONTEXT_LENGTH`, as does any `/v1` request other
  than a chat completion that names one (Ollama drops `options` there). A `/v1` chat completion that
  names none may run at its model's loaded window instead (see
  [above](#v1-chat-at-the-window-it-names)), but this judgement still counts it at the default.

Measured on beta-max, 2026-09-26 at about 23:50Z. A Hermes turn asked for `qwen3.6:35b` at `num_ctx`
65536 while Ollama held that model at its 32768 default for two Hermes `/v1` requests, and was
prefilling OpenClaw's 39,668-token `qwen3.8:27b` turn beside it. The turn waited for the `/v1`
requests. Ollama then logged `predicted to exceed available memory, evicting` and waited for the
OpenClaw turn to finish. The turn sat out its whole 327 s first-byte budget, failed over to core-2,
and core-2 answered about a second later: the routing-log row reads 328,015 ms, failed over from `local`. The
ranker had placed it on `local` because three requests in flight here did not outscore core-2's last
health snapshot, which still counted work that had since finished, plus the one-request local head
start. The OpenClaw turn shows the other half: it loaded beside 35b without an eviction, and its
prefill then ran at about 110 tok/s, 362 s in all, against about 300 alone. A 7,359-token 35b prompt
read at 174 tok/s beside it, against 1,019 alone. Earlier that afternoon the same Ollama relaunched 35b
six times in three minutes, at 65536 after each native Hermes request and at 32768 after each `/v1`
one.

**What it does.** For a chat or completion — the routes a [prompt ceiling](#prompt-ceilings) judges —
with at least one peer that can take the request, the Hub checks each local engine for generations
in flight that the request cannot join: another model's at any window, or, on Ollama, the requested
model's at another window. It counts the generations it placed there itself and the ones peers
forwarded to it, and it asks the engine nothing. A window is read as the engine runs it: the
request's `options.num_ctx` on a native route, else the engine's default as this node states it —
its [context cap](#context-caps-the-window-an-app-asks-for-is-the-window-the-engine-runs), which
`cihub fleet backends --ollama-context` sets to `OLLAMA_CONTEXT_LENGTH`. On a node with no cap, two
requests that name no window match each other, but one that names no window is not taken to match
one that names a number.

A contended engine gives up the `poolLocalAffinity` head start and moves behind the candidates right
after it that are no busier than it on that footing, including a tie. The head start pays for a
prompt cache that a turn here reuses; a reload discards that cache, and a shared engine reads far
slower. It stops at the first busier candidate: both fleet models run one request at a time
(`-np 1`), so a peer with eight requests in flight is eight turns in a row, while a contended engine
may be waiting out a turn that is nearly done. It is **demoted, never removed**, as with slots:
failover still reaches it when everything it gave way to fails, and the routing log then says the
demotion was overridden.

In the ranking order it sits inside [throughput](#throughput-aware-placement), unlike slots. A node
measured too slow misses its whole budget, while a contended engine may only be waiting out a turn that
is nearly done. A [pin](#manual-routing-pins) is applied last, within each group, so a pin at this node
does not put it back in front of a peer it gave way to.

**What it does not cover.**

- Work that reaches the engine without passing through a pool proxy is invisible, as it is to queue
  depth.
- Only the entry node judges, and only its own engines. Peers advertise a count, not what it is for,
  so core-2 can still forward a turn to beta-max while beta-max prefills another model.
- A request the Hub abandoned at its first-byte deadline stops counting here at once, but Ollama may
  still be working for it. On beta-max, Ollama logged the abandoned Hermes turn's 499, and aborted the
  load it was waiting for, about 20 s after the Hub gave up on it. For that long the engine is busier
  than the Hub thinks.
- The Hub does not predict whether two models fit in memory together, or how much a given engine slows
  when it runs two. Either way the engine forfeits its head start, and nothing more.

**Except the engine a session's prefix is warm on.** When [prefix affinity](#prefix-affinity)
qualified the local engine a request's session was last placed on, contention leaves that engine
where affinity put it, while the session's prefix can still be warm there. Contention runs after
affinity, and until this it overruled every affinity hit: on core-2 a ~30k-token Hermes turn for
`qwen3.6:35b`, arriving while OpenClaw's `qwen3.8:27b` was generating there, was moved to an idle leaf
and prefilled there cold (~100 s at ~300 tok/s), and affinity then remembered the leaf, so the session
stayed migrated. A warm prefix beside another model's turn costs less than that.

Only a warm one does, so the Hub checks before it holds the engine. It does not hold it when:

- the session's model is generating there at another window — Ollama reloaded the runner for that
  request, which discarded the prefix, and must wait for it and reload again for this one; or
- the engine does not show the model resident (Ollama's `/api/ps`, Lemonade's `/v1/health`) — it was
  evicted, so the turn would wait out the other model's generation and a load before prefilling cold.

Both are the beta-max wait of 2026-09-26 that contention exists to prevent. Residency is asked only
when the first check passes and the engine is contended, and a read that fails, says it cannot tell,
or takes longer than the 500 ms placement budget does not hold the engine: a warm prefix has to be
shown. An engine with no residency API (vLLM, oMLX) is read as the Hub's memory manager reads it —
serving what it was started with — so the inventory that made it a candidate stands for residency.
Refusing the hold writes one debug line naming which check failed. With affinity off, standing aside
(over its limit), remembering another engine, or unable to show the prefix warm, contention judges
exactly as described above.

**On by default.** `HUB_POOL_CONTENTION_PLACEMENT=off` turns it off.

**Seeing it.** Each routing-log entry carries `contention`: `null` when no local engine was
contended, otherwise `{ numCtx, demoted: [{ node, backend, busyWith, runsAt, behind, overriddenBy }], overridden }`.
`numCtx` is the window the request named. `busyWith` lists the generations it could not join, as
`{ model, numCtx }`, and `runsAt` is the window it would have run at on that engine. Each of those
windows is resolved as the engine runs it, and is `null` when the request named none and this node
states no default. `behind` lists the nodes the engine gave way to, and is empty when it kept its
place. `overriddenBy` is `'affinity'` when the engine would have given way but prefix affinity held
it, and `null` otherwise, including when affinity qualified the engine but the prefix could not still
be warm there (the row's `affinity` is then a `skipped` with `qualified: true`). `cihub pool log`
prints one of four lines. A Hub with a tailnet name prints that name where these say `this Hub`:

- `↳ moved this Hub (busy with qwen3.8:27b at num_ctx 65536; this one at num_ctx 65536) behind <node>`
  when the engine gave way.
- `↳ placed anyway on this Hub (…): nothing it gave way to answered` when failover reached it.
- `↳ kept this Hub (…) first: every node after it was busier, or moved behind it by a line above` when
  it kept its place and served the request.
- `↳ kept this Hub (…) first: it holds this session's prompt prefix, which prefix affinity follows over contention`
  when affinity held it and it served the request.

## Prefix affinity

The ranker scores queue depth, pressure and tier, and all three read the same for a node that holds a session's prompt prefix in its KV cache and a node that would prefill it cold. For an agent turn that is most of the turn. Measured on one fleet node through the pool proxy, 2026-09-20: OpenClaw's first turn was **44,340 prompt tokens, 258 output, 100.8 s wall**, and Ollama's journal put `prompt processing` at **67.34 s (608 tok/s)** of it. The agent's second model call in the same turn — 44,630 tokens, the same prefix — got only a partial cache hit (`cached n_tokens = 15958`, **28,672 tokens re-prefilled in 63 s**): the four Ollama slots (`OLLAMA_NUM_PARALLEL=4`, fleet-wide since that day) are shared with other traffic, and the pool had no notion of which node, or which engine on it, held the session's prefix. The `poolLocalAffinity` head start only hedges the case where the previous turn ran *here*; a session that a pin or a busy queue once sent to a peer re-prefilled wherever the ranker put it next.

So the pool remembers. Every chat, completion or generate request (the routes a [ceiling](#prompt-ceilings) judges — never embeddings) gets a **session key**, and the node and engine that last served that key are moved to the front of the ranked list while their queue is shorter than `poolPrefixAffinityMaxInFlight`. The limit counts the request being placed: at `2` the remembered node takes the call when it is idle or has one other request in flight, and hands it on at two or more, because past that point waiting behind the queue costs more than the ~60 s of prefill it would save.

`poolPrefixAffinityMargin` (default `0`, range 0–10) widens that limit when the whole fleet is busy: past the limit, the remembered engine still qualifies while its queue is no more than the margin deeper than the least-loaded other candidate's and is still under 20 requests, since re-prefilling elsewhere would then save no queue worth the prefill. It only widens a limit that is on. At `poolPrefixAffinityMaxInFlight: 0` affinity is off and a margin does nothing — a fleet node accepted a margin of 3 at limit 0 on 2026-09-29 and routed exactly as before — so Settings → Network → Hub Pool says so under the tuning inputs whenever a margin is set with the limit at 0.

**The key.** An app that knows where its session begins and ends sends it: `X-Hub-Pool-Session: <any opaque id>` — a chat id, an agent run id — the same on every call of one session (1–128 characters of letters, digits and `. _ : @ / + = -`, starting alphanumeric; anything else is ignored). Without the header the proxy digests the **head** of the prompt: the leading `system` message(s) and the first message after them for a chat body, the `system` and `prompt` fields for a completion or generate body — every byte of each, one SHA-256 over text the proxy serialises for the forward anyway. The head is identical across every call of an agent session however the conversation grows, so it names the session without the app's help; and the first message after the system prompt is what tells two sessions of one agent apart, since they share every byte before it. The model is part of both forms of the key, since a cache is per loaded model. The key is never logged or stored anywhere but the in-memory table below.

The key must name **one** session, and the digest used not to. An earlier build read only the first 4 KB of the head. An agent whose system prompt alone filled that gave every one of its sessions the same key, and the table remembered the node that last served *any* of them. Measured on one fleet node, 2026-09-21, at `poolPrefixAffinityMaxInFlight = 8`: six concurrent sessions shared one byte-identical 25k-token system prefix and differed only in their first user message. Every session's first turn logged `hit`, `remembered: local`, though none had been served. Once [slot awareness](#slot-aware-placement) moved two of them to a peer, the shared entry flipped to that peer, and the later turns of the sessions still local went to the peer **cold** — 14–42 s to a first byte where the warm node gave about 1 s. Herding sessions onto one node and bouncing them together is worse than no affinity, so the window is gone and the whole head is digested. One case remains that the digest cannot see: an agent whose first turn is a fixed template, with the task somewhere later, still keys its sessions together. That agent should send the header. A completion or generate body has no turn structure to stop at, so its `prompt` is digested whole. An app that rebuilds the conversation into `prompt` each call keys every call apart and gets no affinity from the digest — never the wrong node, only the ranker's order — until it names its session with the header.

**A preference, never a rule** — the same three properties as a [pin](#manual-routing-pins): it reorders the list the ranker built, so it cannot resurrect a node the pool excluded; a key nothing is remembered for changes nothing; every other candidate stays behind in ranked order, so failover is untouched. It is applied *before* the ceiling and throughput splits and the pin, so each of those still wins over it: an operator's ceiling or pin is a statement, affinity is a hint. (A throughput demotion also wins, which is a trade left unmade on purpose — a node that is slow cold is exactly the node whose warm cache matters most, but the pool cannot see whether the cache survived.) [Local engine contention](#local-engine-contention) is the one later step it wins over: an engine affinity qualified is not demoted for another model's turn there, while the session's prefix can still be warm on it.

**What it remembers.** Where each key was last placed: the node, the engine, and when — written as each attempt is placed, not when it answers, so a session's next call arriving while this one is still prefilling (an agent's parallel tool calls do) follows to the engine already reading the shared prefix. A failover overwrites the entry with the candidate that actually took the work, and a request that failed on every candidate forgets it, so the next call ranks fresh. Entries expire **10 minutes** after their last placement (`HUB_POOL_PREFIX_AFFINITY_TTL_MS` to change it): a prefix lives in a slot's KV memory, which survives while the model stays loaded and no other prefix has claimed the slot, and with four shared slots whether it is still there after ten idle minutes is a guess. At most 1,000 keys are held, least recently placed dropped first; all of it is in memory and a restart forgets it.

**What it says.** Every judged response carries `X-Hub-Pool-Affinity` beside the [serving-node headers](#operator-status-and-routing-log), and the routing-log row carries `affinity`:

| `outcome` | Meaning |
|---|---|
| `hit` | The remembered node and engine were placed first. `qualified: true` means affinity put them there (under the limit, or within the margin); `qualified: false` means the ranker did on its own while affinity stood aside, which the 2026-09-29 fleet test logged at one in flight against a limit of 1 and read as affinity working. `X-Hub-Pool-Served-By` still names whoever *answered*: a `hit` that failed over shows the walk in `failedOverFrom`. |
| `skipped` | Remembered, and a candidate, but not placed first. `qualified: false` means its queue was too deep to qualify; `qualified: true` means a later step — a ceiling, a throughput demotion, a pin, or [local engine contention](#local-engine-contention) on an engine the session's prefix could no longer be warm on — put another node first, and the row's other sections say which. |
| `miss` | Nothing remembered for this key (a session's first call, an expired entry, a Hub restart), or the remembered node and engine can no longer serve the model (`remembered` still names it). |

The row also carries `key` — `header` when the app named the session with `X-Hub-Pool-Session`, `hashed` when the proxy digested it from the prompt — with `qualified`, `remembered`, `inFlight`, `leastLoadedInFlight` (the least-loaded other candidate's queue, which the margin is measured from), `maxInFlight` and `affinityMargin`, and never the key itself. `cihub pool log` prints a line for a `hit` and a `skipped`, ending in `session from X-Hub-Pool-Session` or `session from prompt digest`, and nothing for a `miss`; an unqualified `hit` reads `landed on <node>, which holds this prompt's prefix, by ranking alone`, never as affinity following the session. `qualified` says affinity's test passed, not that passing changed the order: a remembered engine under the limit that the ranker had put first anyway is `true` too. A row from a Hub predating `qualified` is read from its limit, and from its margin when the row names `leastLoadedInFlight`; a margin row from a Hub that shipped the margin before that field reads `this Hub's row does not say whether its margin qualified it`, since it may have qualified by the margin or not. A `hit` on a session's very first turn is the signature of a key naming more than one session: check `key` first, since a digest can only guess at a session's edges and a header states them. On the all-candidates-failed 502 the header is set too, since a turn that failed everywhere is one an operator will want to know was or was not following its prefix.

**Off by default**, for the same reason as `poolProbeSnapshotTtlMs` and `poolPressureWeight`: at `0` no prefix is hashed or remembered and a node that takes this image with its settings untouched ranks byte for byte as before, so it is a valid control for the one node where affinity is on. Validate it one node at a time:

```bash
curl -X PATCH .../api/inference/pool/settings -d '{"poolPrefixAffinityMaxInFlight": 2}'
```

Then compare an agent session's second-call `prompt processing` in the engine's journal, and the routing log's `affinity` column, against a node still at `0`. Raise the limit on a node whose engine has more slots than the fleet's four, or whose sessions are long enough that even a deep queue beats a cold prefill; `1` is "only when idle".

## GPU pressure: a second load signal, AMD-only and off by default

Queue depth answers "how much work has this node accepted". It does not answer "is this machine's GPU already committed" — a card saturated by ComfyUI, a direct `ollama run`, or another orchestrator sharing the same host engine is invisible to every queue counter in the system, and that node still advertises an empty queue.

The **pressure band** is a second, independent signal for exactly that question: an integer `0`–`3`, or **absent** meaning *unmeasured*.

### How it is measured

A sampler takes one reading every 10 seconds, entirely off the request path — ranking a request reads an in-memory number and forks nothing. Sources are tried in order and the first that answers wins:

| Source | What it reads | Status |
|---|---|---|
| `host-file` | `busyPercent` from `/data/state/hardware/gpu_pressure.json` | **Nothing in this repo writes this file.** It is the extension seam for vendors the Hub container cannot see. A file whose `schemaVersion` is not 1, or whose `sampledAt` is more than 60 seconds before or after this Hub's clock, is ignored. |
| `amd-drm` | `gpu_busy_percent` from `/host/sys/class/drm/card*/device`, the busiest card | Tried only when the Hub's hardware profile reports an AMD GPU, and it needs the host `/sys` mounted — see *Enabling the AMD source* below. |

Readings are smoothed with an EWMA (α = 0.4) and quantised with a 5-point deadband (enter a band at 0.40/0.70/0.85 occupancy, leave it at 0.35/0.65/0.80), so a value oscillating across a boundary does not flap the number every peer is ranking on. Rises may skip bands; falls walk down one at a time. The band stays unmeasured until two samples have landed, and again once the newest sample is older than 30 seconds.

Sampling only runs while this node has at least one **connected peer** — the band exists to be compared against another node's. A single-node Hub arms no sampling timer, runs no query of its own for this and reads no file. The peer health tick, which already lists the peer rows, turns sampling on and off.

**Why AMD only, and why the other sources were cut.** `gpu_busy_percent` is the amdgpu driver's own duty-cycle counter and is the one number available here that actually tracks whether the device is working. The reviewed design also carried two VRAM-residency sources — Ollama's `/api/ps`, and a CPU-spill fraction. Both were removed: resident weights read the same whether an engine is generating or idling out its `keep_alive`, so a band built on them would have rated the *coldest* node the least busy, which is precisely the inversion `poolLocalAffinity` exists to price. NVIDIA and Apple nodes therefore report **nothing**, which is honest, until someone writes the host file. Adding a vendor is a writer change (a desktop timer, or a systemd timer on a fleet node) plus nothing at all in the Hub.

### Absent means neutral, never idle

This is the property the whole feature turns on, and it holds end to end:

- A node that cannot measure **omits** `gpuPressure` from its capabilities payload rather than sending `0`. Absence and idleness do not share an encoding on the wire.
- A reader turns an absent, stale, or invalid band into `UNKNOWN_PRESSURE = 1` — mid-band, deliberately not `0`, exactly as `UNKNOWN_PEER_LOAD` already works for queue depth.
- A peer's reported band is discarded once its snapshot is older than three health polls, and clamped to `null` unless it is an integer in `0..3`. `last_capabilities` is JSON a paired peer fully controls.
- A peer's self-reported band is **floored** by what this node has forwarded there and not yet finished reading: the larger of the two is used, and the floor survives a stale snapshot. Otherwise a peer that hardcodes `gpuPressure: 0` wins every tie forever and the band becomes an attack surface rather than a signal.

On a fleet where most nodes cannot measure, the alternative — reading silence as "idle" — would systematically route work to whichever machine knows least about itself.

### How it enters ranking

`poolPressureWeight` defaults to **`0`**, and at `0` the band is *arithmetically absent*: the score term vanishes and the pressure key is not evaluated by the comparator at all. Ranking on a fresh Hub is byte-for-byte what it was before this feature existed — by construction, not by an argument about what can be measured.

At `1` the score is PAIR's `pending + pressure`, plus the usual local-affinity handicap on peers. That is what lets a node whose queue is empty but whose GPU is committed hand work to a calmer peer. A band is worth one queued request per unit of weight, so a materially shorter queue still wins.

**Do not try to read latency out of this number.** `docs/fleet-benchmark-results.md` §1.1 shows paired throughput ratios swinging 1.57–3.65× on a code prompt and ~1.0× on a prose prompt, on identical hardware, model and build. A 0–3 band cannot predict time-to-first-token and is not intended to. It answers one question — *is this machine's GPU already committed?* — and is used only as an ordering key.

### Enabling the AMD source

The reader ships; the mount does not. `/host/sys` is not bind-mounted by any compose file in this repo, so **out of the box every node reports no band and ranks neutral**, which is the same no-op the default weight already guarantees.

To enable it on a Linux AMD node, add one line to the `ci-hub` service's `volumes:` and recreate the container:

```yaml
      - /sys:/host/sys:ro
```

It must be `/sys`, not `/sys/class/drm`: `card*/device` is a symlink into `/sys/devices/…`, so a narrower mount yields dangling links. The mount is read-only and exposes kernel device metadata rather than data — materially less powerful than the Docker socket already mounted alongside it — but it is a real container-posture change, which is why it is an operator decision rather than a default. It is deliberately not in `docker-compose.prod.yml`: a new unconditional bind mount is the one part of this feature that could stop a Hub booting, peerless single-node ones included, and it has not been verified against Docker Desktop on macOS and Windows where the same compose file runs.

Then set the weight, on each node that should act on it:

```bash
curl -X PATCH .../api/inference/pool/settings -d '{"poolPressureWeight": 1}'
```

### End-to-end lag

A change on one node reaches another node's ranking through: the EWMA (~30 s to 64% of a step), then that peer's next capability poll (`poolHealthPollSeconds`, 30 s by default). Worst case is roughly **90 seconds at the default cadence, and about 5 minutes at the 300 s maximum**. The band is a steady-state signal about a machine, not a per-request measurement.

## Container counts: what the rest of the fleet is running

A paired peer's capabilities payload carries one more optional key, `containers`, so the operator surfaces can answer "how loaded is the rest of my fleet" without a second route or a new probe:

```json
"containers": { "running": 6, "stopped": 2, "total": 8, "cpuPercent": 91.25, "memoryBytes": 5368709120 }
```

**Counts and aggregate resources only.** No container names, no per-container rows. A peer learns how loaded a box is and never which applications it runs. Model ids are already shared by name because models are what the pool *offers* and a peer cannot rank a node without them; containers are offered to nobody, so this stays coarse deliberately.

**Scope is the containers this Hub manages** — the compose projects `AppRuntimeMonitorService` already samples for `/resource-monitor` — not the whole Docker daemon. A container started by hand outside compose is invisible to that sampler and absent from these totals. `stopped` is `total - running`, so the two sum; everything that is not `running` (including `paused` and `restarting`) lands in `stopped`, and a `docker compose down` removes containers entirely rather than making them stopped.

### Absent means not reported, never zero

The same rule as [GPU pressure](#absent-means-neutral-never-idle), and it is what the shape is designed around. Four states, three encodings:

| State | On the wire | How it must read |
|---|---|---|
| Peer on a pre-container build | key absent | not reported |
| Peer whose operator set `poolShareContainerStats: false` | key absent | not reported |
| Reporting, nothing running | `{ "running": 0, ... }` | 0 containers |
| Reporting, busy | real numbers | real numbers |

The first two being indistinguishable is correct: both mean *"we cannot tell you"*, and neither may ever be drawn as an idle machine. A node whose own sampler has no recent collection omits the key for the same reason rather than publishing zeros it did not measure.

- **No new probing on the poll path.** The producer reads only the sample the runtime monitor's 60 s timer has already collected, and reports nothing at all when the last *successful* collection is over two intervals old. `GET /capabilities` answers every peer's 30 s poll under a 15 s budget, and three overruns mark a healthy node unreachable — a Docker fan-out here is that incident again.
- **`acceptingWork: false` does not blank it.** Container counts are a health signal, not an offer of work, so they follow `inFlightRequests` and not `backends`. A node that has stopped taking work is exactly when an operator needs to see whether it is still busy.
- **Validated on the read path.** `last_capabilities` is free-form JSON a paired peer fully controls, so negative, non-finite, absurd, wrong-typed or self-contradictory figures (more running than exist) are rejected wholesale and surface as `null`. One bad field rejects the whole rollup rather than leaving a half-truth that reads as measured, and a rejected value never becomes `0`.

`GET /api/inference/pool/status` and `GET /api/inference/pool/peers` both carry the clamped, freshness-gated value as `containers` on each peer row — not the raw jsonb, for the same reason `gpuPressure` is not.

## Kill switches: three levels, one precedence

Resolved in `common/helpers/hub-pool.ts` (`resolveHubPoolDirections`) and nowhere else, highest first:

1. `HUB_POOL_USER_DISABLED=true` — both directions off.
2. persisted `poolEnabled === false` — both directions off.
3. `HUB_POOL_OUTBOUND_DISABLED` / `HUB_POOL_INBOUND_DISABLED` — that direction off.
4. persisted `poolOutboundEnabled` / `poolInboundEnabled === false` — that direction off.
5. per-peer `hub_pool_peer.enabled === false` — that peer only, in **both** directions.

The master short-circuits both directions rather than being folded in per-axis, so an operator who turns pooling off never has to reason about what the directional switches were left at. Every switch is opt-out (absent = on), so an untouched `settings.json`, no new env vars and `enabled DEFAULT true` on every migrated row resolve to exactly the behaviour of the build before they existed.

**The refusal is deliberately asymmetric, and this is not an oversight to tidy up.** The master switch means *"I have left the pool"*: `GET /capabilities` answers **503**, and paired Hubs mark this node unreachable after three strikes — documented, tested behaviour. Inbound-off and a per-peer disable mean *"I am still in the pool, still using you, just not serving right now"*: `GET /capabilities` answers **200** with the real `hardwareTier` and live `inFlightRequests`, an empty `backends`, and `acceptingWork: false`. The sending node skips such a peer on that flag explicitly — not on the empty inventory, which is pixel-identical to a node whose engines are down. A peer on an older build sees only the empty inventory and behaves correctly anyway. `POST /local/*` additionally answers **503** (never 403, which the sender reads as "it no longer considers us paired" and which would drop a healthy pairing's cached capabilities), covering the window where a peer is acting on a snapshot up to one poll old.

Two consequences worth knowing:

- **The outbound gate lives in `PoolProxyService.buildCandidateList`, not in `listConnectedPeers()`.** The latter also answers `hasConnectedPeers()`, which `inference-env-resolver.ts` consults when it generates an app's env, to decide whether the app's `CI_LLM_BASE_URL` points at the pool proxy. Gating it there would move every app generated while outbound was off onto a direct backend URL. With the gate on the request path, switching outbound off keeps apps on the proxy and changes only which model a refreshed app is handed, since peers drop out of the inventory it is chosen from. Saving either switch through `PATCH /api/inference/pool/settings` requests that refresh. The peer check is only one of two rules that put an app on the proxy: `poolRouteAppsAlways` (setting `hubPoolRouteAppsAlways`, on unless set to `false`) does it whether or not a peer is connected.
- **Two dashboards will legitimately disagree.** A Hub that has disabled a peer still polls it successfully and shows it `connected` (plus a "disabled" pill); the peer shows this node as not accepting work. Both are the honest local truth on each side.

Per-peer disable keeps the pairing, both directional tokens and the health poll intact — that is what makes it instantly reversible, and it means **disabled is not revocation**. An operator who wants the token gone must still Unpair.

**`HUB_POOL_USER_DISABLED` wins over `poolEnabled`.** The env flag is an operator-of-the-box decision that a UI toggle must not be able to undo, so the setting is deliberately *not* projected into `.env`: routing it through `HUB_POOL_USER_DISABLED` would put it behind `generateSystemEnvFile`'s env-first precedence, and pooling could never be turned back on from the UI once the flag had been written to disk. `GET /api/inference/pool/status` reports which switch is in force (`disabledBy: 'env' | 'setting' | null`) precisely so the UI can say "your `.env` overrides this" instead of showing a toggle that appears to do nothing.

**On a desktop install the app rewrites the env file on every launch** and keeps the three `HUB_POOL_*_DISABLED` switches. It keeps two copies of the file, `.env` and `.env.dev` in the data folder, and a switch found in either is written back to both. When the two disagree about a switch, the primary file decides: `.env.dev` on macOS and Linux, `.env` on Windows. A `HUB_POOL_USER_DISABLED=true` in the other file is dropped from both if the primary says `false`. To turn pooling on again, remove the line from both.

## Operator status and routing log

- **`GET /api/inference/pool/status`** (session auth, or see [Reading these without an operator credential](#reading-these-without-an-operator-credential)) answers the whole question in one call: `enabled` / `disabledBy` / `reason` (`active`, `no_peers`, `peers_unreachable`, `partially_disabled`, `disabled_by_env`, `disabled_by_setting`; `no_peers` means nothing is paired, `peers_unreachable` means pairings exist but none is connected, and a pool whose every paired peer is disabled reads `partially_disabled`), `directions` (each of `outbound`/`inbound` with its own `enabled`/`disabledBy`), `routingActive` — which now means outbound is on **and** at least one connected, *enabled* peer exists — the persisted `settings`, `tailscaleAdminApiConfigured` (whether this Hub can enumerate the *whole* tailnet — the boolean only, never the credentials; it is **not** a report on whether discovery works, since the daemon peer map and the Portal registry need no credential and neither result is reported here — the two fields that come close, `localNode.tailscaleConnected` and `localNode.tailnet`, are preconditions rather than results, the latter gating this very leg, and nothing reports the Portal leg), this node's identity, queue depth and per-backend model inventory, and every peer with its status, `lastSeenAt`, `consecutiveFailures`, cached backends/models, and the number of requests currently forwarded to it. Peer rows go through `toPublicPeer`, so the token columns cannot appear. It is cheap enough to poll: one `SELECT`, in-memory counters, the 30s-cached Tailscale status, and a 20s-cached local inventory — it never runs peer discovery (an HTTPS probe per unpaired candidate, plus a Portal dispatch call and, with a credential, a Tailscale OAuth exchange) and never re-probes peers.
- **Every routed response names the node that served it.** `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/api/generate`, `/api/chat`, `/api/embeddings`, and `/api/embed` through the proxy carry these response headers, set before the first body byte so a `stream: true` completion has them too. The last two appear only when they apply:

  | Header | Value |
  |---|---|
  | `X-Hub-Pool-Served-By` | `local` when this node's own engine served the request, otherwise the peer's tailnet FQDN (for example `hub-b.example-tailnet.ts.net`) |
  | `X-Hub-Pool-Backend` | The engine type on the serving node: `ollama`, `omlx`, `vllm`, or `lemonade` |
  | `X-Hub-Pool-Model` | The model the request was routed for |
  | `X-Hub-Pool-Request-Id` | The `id` of this request's row in the routing log. Also sent to the serving peer on the `/local/*` forward, so the peer's inbound row carries the same `id` |
  | `X-Hub-Pool-Affinity` | `hit`, `miss` or `skipped` — where [prefix affinity](#prefix-affinity) found the session, on the chat/completion/generate routes when it is on: `hit` when it landed on the engine holding its prefix, whether affinity or the ranker put it there (the routing-log row's `qualified` says which). Absent otherwise. An app names its session for it with the `X-Hub-Pool-Session` request header |
  | `X-Hub-Pool-Upstream-Status` | The status the engine answered with, when this Hub relayed it under another: `500` on the 400 an engine's refusal of the request goes out as (see **A request no node can serve** under [How it fits together](#how-it-fits-together)). Absent otherwise |

  A request that failed over names the node that *answered*, not the one tried first. On a 502, and on the 503 for a model that does not fit in system memory (see the routing log below), only `X-Hub-Pool-Request-Id` (and `X-Hub-Pool-Affinity`, when affinity applied) is set: a failed call is the one most worth looking up, and there is no serving node to name. `local` is deliberately not this node's own MagicDNS name: the proxy admits any caller inside the appliance without a credential, and `/identify` stopped disclosing the name to unauthenticated callers for the same reason — see [What `/identify` no longer says](#what-identify-no-longer-says-and-where-the-name-went-instead). Nothing else about the peer appears: never its node UUID, and never a container name. Any `x-hub-pool-*` header the upstream engine or peer returns is dropped, so the attribution is always this Hub's own statement. To check by hand: `curl -i` and read the headers, or `curl -sD - -o /dev/null` for headers only.
- **`GET /api/inference/pool/routing-log?limit=&since=`** (session auth, or see below) returns recent routing decisions, newest first: `id`, timestamp, `updatedAt`, direction, path, model, the node that served it, how many candidates were ranked, which attempt won, the chain of nodes that were tried and rejected before it, outcome, upstream status and time to response headers, and `pin` — the shape of the operator pin that ordered the candidates, or `null` (always `null` inbound: a peer's forward is never re-routed) — `promptCeiling`, what [prompt ceilings](#prompt-ceilings) did to the decision, or `null` (inbound too, and for the same reason), `throughput`, what [measured throughput](#throughput-aware-placement) did to it, or `null`, `contention`, what [local engine contention](#local-engine-contention) did to it, or `null`, and `affinity`, what [prefix affinity](#prefix-affinity) did to it, or `null` when it is off or the route is not one it judges. `clientClosed` says the row ended because the caller hung up rather than because routing failed — see the **Client hang-ups** bullet under [How it fits together](#how-it-fits-together), and note that the row still names the node it was waiting on. `requestError` says the row stopped at a node whose error proved the request itself was bad, so the app got that node's answer instead of the next node getting the request: `signature` labels the engine's message (`no-user-query`, `missing-messages`, `invalid-message`, `context-length` or `chat-template` — never the message, which can quote the prompt), or is `client-error` for a 4xx passed through on its status, whose body is never read. `basis` is `definitive`, `confirmed`, `last-candidate` (a verdict returned unconfirmed because no candidate was left to ask) or `status` (the 4xx), and `confirms` names the earlier node a `confirmed` answer agreed with. It is `null` on every other row, and always `null` inbound, where `node` is the peer that sent the work; see the **A request no node can serve** bullet under [How it fits together](#how-it-fits-together). `outcome` is `served` only for an answer below 400: a 4xx, and an engine's verdict on the request, settle `failed` on the node that answered, in both directions. Until 2026-09-29 a 4xx settled `served`, and the Resource Monitor timed each engine refusal (`gemma3:1b does not support tools`, ~5 ms) as a first byte — one moved a node's p50 from 90 s to 18 ms — and left it out of "Failed 30m". The dashboard now counts these as failed, names them as refused, and reads a 4xx status as a refusal even on a row that says `served`. `stream`, `bodyBytes` and `budgetMs` describe the request: whether it streamed (on `/api/chat` and `/api/generate`, a body without `stream` does, as Ollama's native routes do), the UTF-8 size of the body as forwarded, and the header deadline it was given, from the same function the forward's timer uses — a row that failed at exactly `budgetMs` failed on the deadline. `durationMs` stops at the first response headers, which is what the dashboard's first-byte figures read; `totalMs` runs to the end of the response body relayed to the caller, however it ended. `usage` holds the prompt, completion and total token counts the engine reported, attached after the response ends, and stays `null` when it reported none. A request that failed over is **one** entry carrying `failedOverFrom`, not one per attempt, and `attempts` says why each of those nodes was passed over, in the same order: `{ node, backend, status, reason }`, where `reason` is a status (`HTTP 503`, `HTTP 500 (no-user-query)`), a deadline (`No response headers within 327000ms`), a transport error and its code (`fetch failed (ECONNREFUSED)`) or an output fault — never an engine's message. Each failover also writes one log line naming the node, the status and the reason. A reason of `local load refused: …` with no status is this node's engine passed over because the Hub refused to load the model there (see [`docs/system/backend.md`](system/backend.md#model-loading-and-eviction)). What follows the colon is the Hub's own refusal, or for a load the engine failed, the engine's error about that load, which carries no prompt. The engine is tried again after every other candidate has failed, so on such a row `attempt` can be one more than `candidates`. For a request this Hub routes itself, on a unified-memory machine or one with no GPU, the Hub does not send the engine a request whose model does not fit in system memory when the engine would not make room for it either: if no other candidate takes the request, the row settles `failed` with status 503, and the caller gets 503 with the Hub's reason. `localLoadRefused` holds the Hub's reason on a row whose request went to this node's engine anyway, because no other candidate was left, and is `null` otherwise. A `requestError` with `basis: "node"` is the opposite of a refusal: the node answered 200 with output that was cut off or degenerate (see **A 200 that is not an answer** under [How it fits together](#how-it-fits-together)), and the summary counts those in `outputFaults`. `reason` says, in the same few words, why a failed row failed — for a walk that ran out, the last candidate's. Inbound entries record work a *peer* forwarded to this node's engines, attributed to the peer the guard authenticated, under the `id` the sender minted, naming the model the sender put in `X-Hub-Pool-Model` (or the forwarded body's `model`), with a `reason` when the engine answered 5xx or its output was faulty, and `clientClosed: true` when the sender gave up on the forward before this node's engine answered — the sender's walk moving on is not this node failing. It is bounded, in-memory and process-local — no database table, and nothing survives a restart — and it records metadata only: never a prompt, a request body, or a response.

  - **Joining both nodes' rows for one call.** Take `X-Hub-Pool-Request-Id` from the response, or the `id` of the entry Hub's outbound row, and find the row with the same `id` in the serving peer's routing log. Two concurrent calls for the same model get different ids, which a time window cannot separate.
  - **Polling without losing rows.** Pass the previous response's `nextSince` as `since`. You get the rows placed **or changed** at or after it — including a row you last saw `pending` that has since settled — and the row carrying `nextSince` comes back once more, because `since` is inclusive: keep the newest copy of each `id`. `matched` greater than the number of `entries` means `limit` cut the page; a cut cursor page keeps the *oldest* changes, so following `nextSince` reaches the rest without losing any. A full page whose `nextSince` equals the `since` you sent means more than `limit` rows changed in one millisecond: ask again with a larger `limit`. Without `since` you get the newest placements and a `nextSince` to tail from. `since` must be ISO 8601 with a zone (`Z` or an offset); send an offset's `+` as `%2B`, because a query string reads a bare `+` as a space.
  - **Telling a restart from a quiet pool.** `summary.bootId` is random per process and `summary.startedAt` is when this log began: if `bootId` changed, the log you were paging no longer exists. `summary.totalRecorded − summary.recorded` is how many rows the ring has evicted since boot, and `summary.oldestAt` is the placement time of the oldest row still held.
  - **Ring size.** 200 rows by default. Set `HUB_POOL_ROUTING_LOG_SIZE` (200–10,000, read at start-up) for a larger ring; a row is about 540 bytes of JSON and 0.8 KB of heap, so 10,000 rows is about 8 MB. A call without `limit` still returns at most 200 rows, so the dashboard's poll (every 15 seconds, or every 5 while its **AI pool** tab is open and a request between Hubs is running) does not grow with the ring; ask for up to 10,000 with `limit`.

### Reading these without an operator credential

Two credentials read pool status and the routing log without being operator credentials. Everything else answers them as before.

- **A `qa:read` API key.** Mint one on the Hub with `cihub api-key create --name fleet-qa --scope qa:read`. It reads `GET /api/inference/pool/status`, `GET /api/inference/pool/routing-log`, `GET /api/apps/:urn` (without the app's `config`, which holds install-form secrets), and `GET /api/apps/install-queue`, and every other GET answers it 403 `AUTH_ERROR_QA_READ_KEY_ROUTE_NOT_ALLOWED`. A write answers 401: the Hub looks the key up only on a GET or HEAD, so a pool peer's bearer-authenticated `POST /local/*` forward never pays for a key-store query. Use it for test harnesses and monitoring instead of the Portal device key, which is grant-exempt operator authority that Portal also holds. The handlers it reaches are the ones marked `@ObservabilityRead()`, and a test pins that list.
- **The CLI JWT on a Hub nobody has claimed.** A registered but unclaimed Hub answers host-local credentials 409 `AUTH_ERROR_HUB_NOT_CLAIMED`, because there is no operator for them to act as. Status and the routing log act as nobody, so the CLI JWT (signed with the Hub's own `jwtSecret`) reads those two routes anyway; every other route, and every write, still answers 409. The Portal device key does not get this: Portal holds it too, and until someone claims the Hub nobody has agreed to let a cloud-held credential read the pool's topology. `ObservabilityReadGuard` explains the reasoning in full.

## Peer identity: PIN pairing and signed requests

Each Hub has a stable **pool node UUID** and a **key set**: one Ed25519 key and one ML-DSA-65 key
(FIPS 204), minted once and kept in `hub_pool_identity` (one row, id `self`; the ML-DSA-65 key is
stored as its 32-byte seed, encrypted like the Ed25519 key). The UUID never changes — not on a rename, a tailnet move
or a re-registration — and once every pairing has moved to signatures, the private key is the only
pool secret this Hub holds, and for each such peer it stores a public key. Until then a pairing also
holds the encrypted token this Hub presents to that peer (`present_token_encrypted`) and a hash of
the one it accepts (`verify_token_hash`). Holding only public keys is the substantive improvement
over the original directional bearer tokens, where every Hub held, for every peer, an encrypted copy
of a secret that authenticated it to that peer.

**Why two keys** ([ADR 005](adr/005-post-quantum-identity-keys.md)): a quantum computer would break
Ed25519, and a pinned key lives for years. Every signed request carries both signatures and is
refused unless both verify, so it holds if either algorithm holds. ML-DSA-65 adds 3,309 bytes per
request (the signature header is about 4.5 kB), about 1 ms to sign and 0.5 ms to verify (measured on
Node 22, 2026-12-21). Ed25519 is checked first, so a forgery that fails it costs nothing more.

**Pairing pins the peer's UUID to its key set (trust on first use, pinned thereafter).** Once
pinned, requests carry two signatures instead of a token:

```
X-Hub-Pool-Node:      <sender's pool node UUID>     ← the lookup key
X-Hub-Pool-Peer:      <sender's own nodeFqdn>
X-Hub-Pool-Timestamp: <unix ms>
X-Hub-Pool-Nonce:     <16 random bytes, base64url>
X-Hub-Pool-Signature: v2.ed25519+ml-dsa-65.<Ed25519, base64url>.<ML-DSA-65, base64url>
```

Both signatures cover the same text: a fixed preamble (`ci-hub-pool-v2`), the method, the path, the sender's UUID, the sender's claimed
FQDN, **this node's UUID as the sender has it pinned**, the timestamp and the nonce — plus a
canonical hash of the body on every route except `/local/*` (in practice the `/pair/*` bodies, since
`GET /capabilities` has none). The recipient line is what makes a captured signature
non-transferable to another peer; the nonce is recorded, once the signature verifies, in a bounded
single-use cache in this process's memory for the ±300 s skew window, so a replay is refused within
one process. A restart empties the cache, and a full cache refuses every signed request until
entries expire; one sender can hold at most a quarter of it. The body hash is deliberately **not**
included on `/local/*`: the recipient UUID, nonce and timestamp already make a captured forwarding
request unusable, and canonicalizing a megabyte embeddings batch on every hop is not affordable on
the streaming path.

### The PIN, and what it actually buys

`POST /pair/request` is the module's only unauthenticated write. Without a PIN it will create a
`pending` row — and store a caller-supplied token as this Hub's outbound credential — for anyone who
can name a plausible FQDN on this tailnet: the suffix check refuses a name from anywhere else, but a
suffix is only a string, and the device-membership check that would catch a fabricated one needs an
Admin API credential that is optional. **With a PIN, a wrong guess creates nothing**: no pending slot,
no planted outbound token, no pinned identity.

Generate one on the receiving Hub (**Settings → Network → Hub Pool → Pairing PIN**, or the mint
route) and type it into the initiating Hub next to the address. Six digits, ten minutes, single use,
five wrong attempts destroy it, and a source that keeps guessing is refused with a 429 on the same
strike-and-backoff limiter the inference module uses for unservable models. Wrong, expired,
already-used and none-outstanding all answer with the *same* 401 — telling a caller whether a PIN is
even outstanding would make the space searchable in two steps. The digits are returned exactly once,
by the mint call; `GET /pool/status` reports only `pairingPin: { active, expiresAt }`.

**What "a source" means, precisely.** The 429 limiter is keyed on the claimed FQDN and, *when the
Hub can honestly identify it*, on the caller's IP. Behind Traefik or the Cloudflare tunnel that
takes work: without proxy trust `request.ip` is the proxy's own private address, identical for every
caller in the world, and keying on that would not be a stricter limit but a different one — a global
lockout, which would let anyone who can reach the tunnel stop the operator pairing at all. The Hub
now resolves its trusted hops itself (`ProxyTrustService`: the two edge hops and Traefik's address),
but that only names the real client for traffic that crosses Traefik, and pairing does not: Portal
routes the Hub's own hostname straight to its published port, and a tailnet peer arrives through
`tailscale serve`. So `callerSourceIp` is unchanged — the IP key is used only when `HUB_TRUST_PROXY`
is set or the request carries no reverse-proxy provenance (the LAN and tailnet case, which is how
peers actually arrive). Otherwise the cooldown runs on the claimed FQDN alone, which is why it
is the second layer. **The real bound on a PIN's exposure
is the per-PIN ceiling: five wrong guesses destroy it, whoever makes them, so total exposure is
5/10⁶ regardless of how many sources try.** That ceiling also lets anyone who can reach
`pair/request` destroy an outstanding PIN with five wrong guesses; mint a fresh one if pairing
reports the PIN refused. `pair/request` and every route behind `PoolPeerGuard` refuse a request that
carries a Cloudflare edge header (`cf-ray` and the others in `TUNNEL_MARKER_HEADERS`), so that caller
has to be on the LAN or the tailnet.

A PIN authenticates the *request*, not the operator's decision. The row still lands **pending** and
still needs a confirm, which now renders the requester's FQDN *and* its key fingerprint side by side.
A PIN read aloud or over a shoulder therefore gets an unintended node into an approval list, never
into the pool.

Pairing **without** a PIN behaves exactly as it did before: same flow, same 20-row ceiling, same
24-hour sweep. The identity exchange still happens, but on `/pair/confirm`, which `PoolPeerGuard` has
already authenticated — so a legacy pairing ends up pinned too, without an unauthenticated identity
claim ever being stored.

### Upgrading an existing bearer pairing

A pairing that predates this ships unchanged and keeps working: every new column is nullable, and the
legacy branch of `PoolPeerGuard` is the same code it was. The upgrade then rides the existing health
poll — a peer still on tokens reports its `nodeUuid` on the (authenticated) `capabilities` response,
and the poller calls `POST /pair/upgrade` with the bearer token it is about to retire.

This is a **transfer of an existing trust relationship onto a stronger carrier**, not a fresh
trust-on-first-use bootstrap. It is exactly as trustworthy as the pairing it inherits, and it does not
launder a pairing that was bad to begin with. `/pair/upgrade` never replaces a pinned key. On a row
that already holds one, it accepts only that same UUID and key and answers 409 to any other. While
this Hub has not yet seen that peer sign, it pins the same key again with a fresh grace window.
Changing a pinned identity still means unpairing and pairing again.

The crossover is bounded and self-healing:

- The side that learns the peer's key from a **response** knows the peer has its key, and signs from
  then on.
- The side that learns it from a **request** cannot know its own reply arrived, so it keeps
  presenting its bearer token and opens `bearer_grace_until` — by default ten minutes, or four health
  polls, whichever is longer.
- The moment a correctly signed request from that peer is *observed*, `signed_seen_at` is stamped
  and the grace window is cleared, and from then on that peer's bearer token is refused. Both token
  columns are nulled on the next successful health probe of that peer. An old database backup then
  holds tokens that authenticate nowhere.
- If the window closes with no signed request ever seen, the pinned key is **rolled back** rather
  than enforced, and the exchange is retried on a later tick. Enforcing it would lock out a peer that
  is behaving correctly.

The no-downgrade rule is therefore keyed on evidence, not on a clock: a bearer token is refused only
for a row whose key is pinned **and** which has been seen signing. `poolRequireSignedPeers` (default
**false**) removes the legacy branch outright, on the guard and on the outbound client alike — flip it
only once `GET /pool/status` shows every peer with `authMode: 'signed'`, because on a mixed fleet it
is an outage. The dashboard has no switch for it. `cihub pool require-signed` sets it and refuses
while any paired peer is still on the bearer path, and `cihub pool allow-bearer` turns it back off.
`PATCH /api/inference/pool/settings` takes the same field. `authMode` reads `signed` only once this
Hub has seen that peer sign a request with its pinned key and no grace window is open, which is the
evidence both directions need. Check `localNode.identity` as well: a Hub whose private key cannot be
decrypted cannot sign at all, and `cihub pool require-signed` refuses on it.

### Identity, addresses and rotation

Identity beats address. A signed peer that turns up under a new MagicDNS name has *moved*: the name
change is authenticated by the signature that carried it, recorded, and applied by the health tick
when the new name is on this Hub's tailnet (a name off it is logged and the old name kept; while
this Hub cannot read its own tailnet, the check is skipped, as it is for pairing) — never
written from inside the guard, because `node_fqdn` is UNIQUE and a collision there would turn an
authenticated request into a 500 and permanently redirect this Hub's outbound pool traffic. This fixes
a live defect: a rename used to break a pairing permanently, with the poll simply failing forever.

`POST /pool/identity/rotate` mints a new keypair, keeps the UUID, and **unpairs every peer** —
every one of them has pinned the old key and there is no signed-rotation message in this protocol. It
runs in two phases: the unpair calls go out first, signed with the key that is about to be destroyed,
and the response names the peers that could not be reached so the operator knows which Hubs still
hold a stale row.

### Failure modes, and why none of them is fatal

`EncryptionService` derives its key from `JWT_SECRET`, so a regenerated `.env` over a retained
Postgres volume — an ordinary reinstall — leaves the stored private key undecryptable. That must never
be fatal, and it is not:

- Identity load is lazy, memoized, retried on a timer, and **never rejects at its caller**. A throw
  would take down whatever touched pooling first, on every appliance running this build, peerless
  single-node ones included.
- There is deliberately **no boot-time warm**. `EncryptionService` runs `pbkdf2Sync` at 100,000
  iterations — measured at 42.8 ms — so warming the cache at startup held the event loop for 43 ms
  on every boot of every Hub, pooling or not. A Hub with no peers whose Hub Pool page is never opened
  now mints no identity at all. Each caller is already async and already awaiting something slower,
  so it is paid once, on first use, off the boot path.
- `node_uuid` and `public_key` are stored in the clear, so such a Hub can still *verify* its peers
  (verification needs only their public keys and this node's own UUID) while it can no longer *sign*.
  **It does not keep routing, though — the pairings need redoing.** The bearer token this node
  would fall back to is `present_token_encrypted`, sealed with the same `JWT_SECRET`-derived key,
  so it is just as unreadable, and every outbound probe fails with `No outbound pairing token
  stored` (or the raw decrypt error). Inbound keeps working for exactly as long as the peer keeps
  signing: the moment this node's grace window for that peer lapses without a signed request of its
  own, the peer rolls its pin back and starts presenting *its* bearer — which this node refuses,
  because it has already seen that peer sign (`bearerStillAccepted`). Both directions end in a 401
  loop that never trips `unreachable` on the node that is actually up (`/identify` still answers),
  and nothing about it self-heals. A fleet node stayed in this state for four days in September 2026.
  **Recovery:** `POST /pool/identity/rotate` on the affected node (it re-seals a fresh keypair under
  the *current* secret, keeping the UUID; the unpair it does is of pairings that are already dead),
  delete that node's row on each peer, and pair again. The rotation is a route only: no dashboard
  action or `cihub` command calls it, so send the request with an operator credential.
- The row is **never silently re-minted**. A new public key would unpair the whole fleet to work
  around a recoverable environment problem.
- The reason appears as `localNode.identity.identityError` on `/pool/status`, exactly the way a down
  inference backend already appears as `capabilitiesError`.

### A peer whose identity changed

A Hub whose database is recreated comes back with a new UUID and key under the same MagicDNS name. On
2026-09-16 a compose project-name fix created a fresh `ci_hub_pgdata` volume on one fleet node. Every peer
still had the old identity pinned. Their signed probes addressed a node that no longer existed, so
that node answered each one with a 401. The peers logged `capabilities probe ... failed: 401` for 28
hours, and nothing said the pairing had to be redone.

A Hub now tells that case apart from the others:

- A signed request carries `X-Hub-Pool-Recipient`, the UUID the sender has pinned for the receiver.
  The signature already covers that value, and the header only puts it in the clear.
- When the header names a UUID the receiver does not hold, the guard answers 401 with
  `X-Hub-Pool-Refusal: identity-mismatch`. This is the one refusal the guard names. It tells a caller
  only that a UUID it already knew is no longer this node's. The current UUID is never sent.
- The prober classifies each failed health probe as `unreachable` (no answer, a 5xx, or a 403),
  `unauthorized` (a bare 401), or `identity_changed` (a 401 with the refusal header). The verdict
  appears as `probeFailure` on each peer in `GET /pool/status`, with an `action` that names the
  commands to run. `cihub pool status` prints it under **Peers refusing this Hub**, and
  `cihub pool doctor` fails check F1.
- `unreachable` keeps the normal cadence, because it clears on its own. The two refusal kinds back
  off from two polls to at most 15 minutes. `identity_changed` also leaves routing on the first
  strike instead of the third.
- This node never trusts the new key by itself. A far end that says its key changed is exactly what an
  impostor at that name would say.

If `cihub pool status` shows **identity changed** for a peer, re-pair in this order:

1. On this Hub, run `cihub pool unpair <peer name>`. The stale row has to go first, because
   `pair` answers 409 while it exists, and a PIN request from the far side is ignored.
2. On the peer, run `cihub pool pairing-pin`.
3. On this Hub, run `cihub pool pair <peer name> --pin <digits>`.
4. On the peer, open **Settings → Network → Hub Pool → Pending requests** and compare the request's
   key fingerprint with the `Identity` line of this Hub's `cihub pool status`. Then approve it there,
   or run `cihub pool approve <this Hub's name>`, which prints the request's fingerprint too and
   checks it for you when you pass `--fingerprint`.

If it shows **credentials refused** instead, the far end runs a build without the refusal header or
refused for another reason. Run `cihub pool status` on the peer. If this Hub is not listed there,
re-pair as above. If it is listed, compare the two clocks: a signed request allows 5 minutes of skew.

The classification is process-local and rebuilt by the next failed probe after a restart.

### A pairing made before key sets

Pool protocol 3 replaced Ed25519 signatures with Ed25519 + ML-DSA-65 key sets (see
[ADR 005](adr/005-post-quantum-identity-keys.md)). A pairing made earlier pinned the peer's Ed25519
key alone, and nothing is carried over: the release is a clean break, because there were no pools
between real users' Hubs to keep.

- On its first start with protocol 3, a Hub adds an ML-DSA-65 key to its identity and keeps its UUID
  and its Ed25519 key.
- A pairing whose row pins an Ed25519 key alone is not probed at all. It is reported as `key_retired`
  (`cihub pool status` shows **old pairing**; the settings page shows **Needs re-pair**), leaves
  routing at once, and is kept so the operator can see which Hub it was.
- The guard refuses everything such a pairing sends: its signatures and its bearer token.
- A Hub on protocol 2 cannot pair with one on protocol 3. A protocol-3 Hub does not pin an identity
  claim with no ML-DSA-65 key, and `cihub pool probe` reports a protocol-2 Hub as not pairable.

To pair again, update both Hubs, then run `cihub pool unpair <the other Hub>` on **both**, and pair as
under [A peer whose identity changed](#a-peer-whose-identity-changed), from step 2.

### What `/identify` no longer says, and where the name went instead

`GET /api/inference/pool/identify` is unauthenticated and reachable through the Cloudflare tunnel. It
is the one peer-facing pool route that answers there: `pair/request`, the other `pair/*` routes,
`capabilities` and `local/*` refuse a request that carries a Cloudflare edge header. It now answers
`{ isCiHub: true, poolProtocol: 3 }` and nothing else. The node UUID and public keys live
on the guard-protected `capabilities` route instead — a UUID whose whole purpose is surviving renames
is a durable correlator, which is the last thing to publish on an open endpoint.

The MagicDNS name was **moved, not deleted**, and the difference matters: something does consume it.
`cihub pool probe` exists so two Hubs on one LAN can pair with no Tailscale OAuth client, and a peer
row is keyed on `node_fqdn`, so pairing by address is impossible unless the address can somehow
produce a name. It is disclosed in the reply to a `POST /pair/request` **that carried a valid pairing
PIN** — that is, to a caller that has demonstrably been in front of the other Hub's screen. An
anonymous caller on the tunnel-published endpoint still learns nothing but the protocol version.

That boundary is the whole design. The probe answers "is there a CI-Hub here, and can I pair with
it"; the PIN-gated exchange answers "and this is who it is".

## What guards what

- **`GET /identify`** needs no credential. It only reads, and what it answers is under [What `/identify` no longer says](#what-identify-no-longer-says-and-where-the-name-went-instead).
- **`POST /pair/request`** is the one unauthenticated write — a would-be peer has no credential yet by definition. It is therefore the most constrained: the kill switch blocks it outright; `fromNodeFqdn` must be a bare hostname (a scheme, credentials, port, path or IP literal is refused, because that value is interpolated into every later `https://<fqdn>/api/...` call this Hub makes to the peer, including the one that carries a freshly issued token); the name must belong to this tailnet, checked in two layers — the MagicDNS suffix always, with no credential needed, and Admin API device membership on top when `TAILSCALE_OAUTH_CLIENT_ID`/`SECRET` are set (an Admin API that is unreachable degrades to a warning rather than blocking a legitimate request, and a Hub that has joined no tailnet has nothing to compare against and accepts); at most 20 inbound requests may await approval at once; and an unanswered request expires after 24 hours. A caller that keeps re-sending can hold a name pending, or fill the 20 slots, for as long as it keeps doing so; **Reject** clears one request at a time. The route refuses a request that carries a Cloudflare edge header, so only callers on the LAN or the tailnet can do that.
- **`/pair/confirm`, `/pair/reject`, `/pair/unpair`, `/pair/upgrade`, `/capabilities`, `/local/*`** require `PoolPeerGuard`, which admits a caller two ways: an Ed25519 signature over the request, resolved by the caller's pinned pool UUID (preferred — see [Peer identity](#peer-identity-pin-pairing-and-signed-requests)), or the legacy `X-Hub-Pool-Peer: <caller's own FQDN>` plus the bearer token *this* Hub issued that peer. The bearer branch is refused for a row that has been observed signing, and refused outright when `poolRequireSignedPeers` is on. It refuses a request that carries a Cloudflare edge header before any lookup, and answers every other refusal with one message.
- **What an approved peer can do.** Through `/local/*` it can run chat, completion and embedding requests, model-listing and `show` lookups on this node's engines, and through `/capabilities` it reads this node's model names, hardware tier, queue depth and container counts, among other figures. It gets the full body of every request the pool forwards to it, prompts included. Approve only Hubs you operate.
- **The operator routes** — `/peers/*`, `/pairing-pin`, `/identity/rotate`, `/pins` and `/settings` — need a signed-in caller (`AuthGuard`). The reads (`GET /peers`, `GET /peers/discoverable`, `GET /settings`) stop there. Every route that changes something (probe, pair, approve, reject, enable, disable, unpair, upgrade, mint or cancel a PIN, rotate the identity, set or remove a pin, `PATCH /settings`) also needs `HubManagerGuard`. That guard admits the operator who claimed the Hub, whatever their organization role, an organization owner or admin, and the CLI and the host-local key. A member gets 403, and a role Portal could not confirm gets 503. `GET /status` and `GET /routing-log` use `ObservabilityReadGuard` instead, described under [Reading these without an operator credential](#reading-these-without-an-operator-credential).
- **The app-facing `/v1/*` and `/api/*` proxy routes** admit a caller two ways, through `InferenceAccessGuard` (the same guard as the OpenAI-compatible `/api/inference/v1` routes on `InferenceController`). **By origin:** the request came from inside the appliance — a source address on one of the Hub's own networks (loopback, its Docker networks, the app networks it joins), no reverse-proxy provenance (`cf-ray` and friends), and no `X-Forwarded-For` hop that is not private. A LAN device needs a key unless `HUB_INFERENCE_LAN_AUTH=trust`. Behind the Cloudflare tunnel `request.ip` is the proxy's own private address unless `HUB_TRUST_PROXY` is set, and these routes spend GPU time on every paired node, so a source-IP check alone would pass public tunnel traffic; the provenance headers are what tell the two apart. Apps reach the proxy container-to-container, carry none of those headers, and are admitted without the guard reading `Authorization` at all — an app sending `Bearer ollama` costs no key lookup. This leg is an origin check, not caller authentication: an app that only declares `hub_integration.inference` is issued no Hub-managed key, so there is no per-app credential to bind to, and any app container can use the pool (the Hub joins each app's own Docker network). **By `inference` API key:** a request the origin check refused is admitted if it carries `Authorization: Bearer <key>` for a key minted with `cihub api-key create --scope inference`. That is how an editor reaches the pool from the public hostname; see [Use your Hub from your editor](editor-inference.md). Refusals are OpenAI-shaped (`{ error: { message, type, code } }`) with `code` `missing_api_key` or `invalid_api_key`, so an OpenAI client shows the reason verbatim. **The tailnet needs a key by default.** A caller on the tailnet — a source address in `100.64.0.0/10` or `fd7a:115c:a1e0::/48`, directly or as a hop behind `tailscale serve` — needs an `inference` key unless `HUB_INFERENCE_TAILNET_AUTH=trust` is set in the Hub's environment (read per request; no dashboard setting or compose entry exists for it). Before 2026-11-25 the default was `trust`, so an upgrade changes what tailnet devices can do. Set `trust` only if every device on the tailnet should spend this Hub's GPUs for free: with it, anyone who can reach the Hub over the tailnet can list models and spend the capacity of every paired node. Limit who can reach the Hub with your Tailscale access controls either way. Any other value keeps the key requirement, and the refusal says so. Containers on the host, loopback, the app subnets and Hub-to-Hub forwarding (`/api/inference/pool/local/*`, signed) are unaffected. Editors and scripts on a laptop need `cihub api-key create --scope inference` first. A `pool` key from [organization access](#organization-access) is accepted on these proxy routes as well, and on none of `/api/inference/v1/*` (audio and images included), `/api/inference/media/*`, or the root-level `/api/version` and `/api/tags`.

## Organization access

A member of the organization a Hub is paired to can use its pool from a Companion app without anyone minting a key for them. Membership is the only rule: there are no per-role or per-device permissions. The person signs in to Companion Portal in the app, the app gets a token from Portal for one Hub, and exchanges it on that Hub.

- **`POST /api/pool-access/key`** with `Authorization: Bearer <Portal token>` and the body `{"clientName":"Scan on studio-mac"}` (1 to 64 printable characters). The Hub takes only a token Portal signed for the `companion-hub-client` app, addressed to this Hub (`aud` = `urn:ci:device:<deviceId>`), marked `ci_use: hub-access`, unexpired, with a verified email, for a current member of the organization. It admits the person as an operator, as a Portal sign-in does, replaces an earlier key they made with the same client name, and answers 201 with `apiKey`, `keyId`, `keyPrefix`, `expiresAt`, `poolPath` and `hub`. The key has the `pool` scope only and expires after 180 days. The app then calls `<hub>/api/inference/pool` + `/api/…` or `/v1/…` with the key as the Bearer token.
- **`DELETE /api/pool-access/key`** with the key as the Bearer token deletes it: 204, and 401 for anything else. If the Hub cannot reach its database, 503 with `key_store_unavailable`.

Errors from the exchange are `{"error":{"code":"…","message":"…"}}`:

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_request` | `clientName` is missing, or is not 1 to 64 printable characters |
| 401 | `invalid_token` | Not a current Hub access token for this Hub |
| 403 | `org_access_disabled` | `HUB_ORG_ACCESS=off` on this Hub |
| 403 | `email_not_verified` | The account's email address is not verified |
| 403 | `not_org_member` | Not a member of this Hub's organization |
| 409 | `hub_not_ready` | The Hub is not paired to an organization, or has no operator yet. An exchange never claims a Hub |
| 429 | `rate_limited` | More than 10 requests in a minute from one address. `Retry-After` says when to try again |
| 503 | `membership_unavailable` | Portal could not be asked. Through the public address Cloudflare replaces the body, so read the status |
| 503 | `key_store_unavailable` | The Hub could not reach its database. No new key was issued. Try again in a moment. Through the public address Cloudflare replaces the body, so read the status |

The keys are listed in **Settings → Security** with the **Pool** badge. The operator who claimed the Hub, or an organization owner or admin, can revoke them there. When a person leaves the organization, the check-in sweep (at least every 15 minutes) ends their access and deletes their keys.

## Operator workflow

1. On each participating Hub, confirm **Settings → Network** shows Tailscale connected.
2. Find the other Hub, by either route. **The two are not interchangeable**: a directory learns a node's
   name, so its candidates can be paired with from the UI, whereas an address probe deliberately learns no name —
   `/identify` does not disclose one — so pairing by address needs a PIN and happens from the CLI:
   - **By directory:** `cihub pool discover`, or the Discoverable devices list in the UI. On a tailnet-connected Hub this already works with no credential. Set the Tailscale OAuth client env vars above to add the whole tailnet. (A registered Hub also asks the CI Portal registry for the other devices in its organization that have reported a tailnet name.) See [Where pairing candidates come from](#where-pairing-candidates-come-from).
   - **By address, no directory needed:** `cihub pool probe 192.0.2.42` (or `192.0.2.42:5002`, or a hostname) confirms a Hub is there; `cihub pool pair 192.0.2.42 --pin <digits>` pairs with it, using a PIN minted on that Hub. See [Finding a peer by address](#finding-a-peer-by-address) for what each half does and does not do.
3. Open **Settings → Network → Hub Pool**. Named candidates appear with a **Pair** button — a Hub found by address is not in that list (it has no name to show yet) and is paired with from the CLI. With no OAuth credential and nothing to list, the section says which variables would add whole-tailnet enumeration rather than showing a bare empty list. It does not claim discovery is off, because it cannot: of the three directories, `GET status` reports only the Tailscale credential and `localNode.tailscaleConnected`, and says nothing at all about the Portal registry. While no Hub is paired, **Set up Hub Pool** at the top of the section opens the [setup guide](#set-up-with-the-guide), and **Add Hubs** does the same once a Hub is paired. The guide's **Find**, **Connect**, and **Approve** steps cover the same ground for Hubs a directory names.
4. On the *other* Hub, a pending inbound request appears with **Approve** / **Reject**, identified by the requester's FQDN and — when the request carried a pairing PIN — its key fingerprint, which is the value to compare against that Hub's own **Pairing PIN** card. Only the UI shows a requester's fingerprint, and `cihub pool peers` does not.
5. Once connected, both Hubs' **Hub Pool** sections show whether pooling is actually routing (and if not, which of the two kill switches is responsible), the `poolEnabled` and `poolLocalAffinity` controls, each peer's status / last-seen / queue depth / hardware tier / engines, the merged list of models the pool can serve and which nodes hold each, and the recent routing decisions with failovers called out.

A peer shown **unreachable** needs no operator action: it is skipped while it fails probes and rejoins on the next successful one. Unpairing is for removing a Hub from the pool, not for recovering one. The exception is a peer that answers but refuses this Hub, shown as **identity changed** or **credentials refused**. It will not recover by waiting. See [A peer whose identity changed](#a-peer-whose-identity-changed).

To validate a real two-node pool end to end — pairing, routing, load handoff, failover, recovery, the
kill switch, and the security checks — follow [`hub-pool-fleet-testing.md`](hub-pool-fleet-testing.md).

Every step above except comparing a requester's key fingerprint is also available headlessly through `cihub pool` — `status`, `doctor`, `peers`, `discover`, `probe`, `pairing-pin`, `cancel-pin`, `pair`, `approve`, `reject`, `unpair`, `pin`, `unpin`, `log`, `enable`, `disable`, `peer-enable`, `peer-disable`, `require-signed`, `allow-bearer`, `ceiling`, `context-cap`, `slots`, `kv-cache` and `update` — which is the path for an SSH-only Hub or a coding agent. It hits the same endpoints with the host-local key from `state/settings.json` (the Portal device key only on a Hub that has not minted one) and runs on the Hub it manages, so approval still happens on the receiving Hub. See [`CLI.md` → Hub Pool](CLI.md#hub-pool).

## Where pairing candidates come from

`GET /api/inference/pool/peers/discoverable` (`cihub pool discover`, and the **Discoverable devices**
list in the UI) answers one question: which unpaired nodes can this Hub *name*? A name is the whole
contract, because pairing from that list means handing an entry's `nodeFqdn` to `peers/pair`. Three
directories can supply one, and `HubPoolDiscoveryService` merges them:

| Directory | Needs | Names |
|---|---|---|
| The local Tailscale daemon's peer map | Tailscale connected on this node | Every tailnet peer this node can see, with no credential at all |
| The Tailscale Admin API | `TAILSCALE_OAUTH_CLIENT_ID` / `TAILSCALE_OAUTH_CLIENT_SECRET` (`devices:core:read`) | Every device on the tailnet, including ones the local daemon does not list |
| The CI Portal device registry | A registered Hub (`cihub register`, so a Portal device key is on disk) | The other devices in this Hub's own Portal organization that have reported a tailnet name at a check-in. Nothing when this device is registered to no organization or to more than one |

Every candidate is then probed at `https://<name>/api/inference/pool/identify`, and only a node that
answers `isCiHub` is offered. Already-paired names are excluded before probing, and so is this node
itself. **None of the three is required.** A Hub with none of them still pairs, by address and a PIN.

A fourth source is off by default. With **Discover Hubs on the LAN (mDNS)** on (`poolMdnsEnabled`, in
**Settings → Network → Hub Pool**) and pooling enabled, Hubs that announce themselves on the local
network are listed after the three above, marked `source: 'mdns'` and `verified: false`. On the default Docker
bridge network the Hub hears only containers on its own Docker networks, so reaching other machines
needs the Hub on host networking. Every field of such a row
came from an unauthenticated datagram and none of it is probed with `/identify`. The UI and the CLI
show these rows without a **Pair** action, and `peers/pair` refuses a `.local` name. Pair that Hub
by its tailnet name, or by address and a PIN.

The credential does not stand on its own: the Admin API is queried with the tailnet name the *local*
daemon reports, so a Hub that has not joined a tailnet enumerates nothing from it however valid the
OAuth client is. A directory that fails contributes nothing and the others still answer, but they are not equally
loud about it. The Admin API leg logs its failure at debug. A failed `tailscale status` read is
logged at warn by `TailscaleService` and answers "not connected", which empties the daemon leg
without failing it. The Portal leg is the quiet one: `PortalClientService.fetchDispatchDevices`
ends `} catch { return []; }`, so the commonest Portal failure — unreachable, or a 4xx/5xx on
`/devices/pool-peers` — produces no log line at any level, and an empty Portal directory is
indistinguishable from a failed one. Only what escapes into `listPortalCandidates`'s own catch
reaches debug.

**What the Portal leg asks.** `fetchDispatchDevices` calls `GET <portal>/api/devices/pool-peers`
with this Hub's device key. Releases from v0.2.65 on make that call. Portal answers with the other
devices in the calling device's own organization, read from its own registration row and never from
a caller-supplied id, and each row carries the MagicDNS name that device reported at its last
check-in (`tailscaleDns`). A device that has reported none is left out, and a device registered to no
organization or to more than one gets an empty list. A Hub checks in about every
15 to 30 minutes, so a sibling can take that long to appear after it joins the tailnet. Portal is a
directory here, not an authority: it does not verify the name, which is the other device's own report.
When this Hub has joined a tailnet it drops a name that is not on it, and it probes `/identify` at
the remaining names before it offers the row.

Older builds called `GET <portal>/api/devices` instead. That route answers a browser session and
refuses a device key, and the failure was swallowed by the silent `catch`, so a Hub on such a build
saw an empty Portal directory whatever Portal held.

**A node two directories both name is offered once.** `mergePoolCandidates` folds on the normalized
FQDN — never on a UUID the far side claims, which would hand a hostile box a way to suppress a real
node from the list — and the tailnet entry wins, because its name is the one the transport will dial.
Only the directory's device id is back-filled onto the winner when it lacks one. That id is a display
value: a Tailscale device id on a tailnet entry, a Portal device id on a Portal one, and `null` in
`hub_pool_peer` either way.

**Portal is a directory, not a transport, and it does not extend reachability.** What it contributes
is a *name* — a MagicDNS name — and everything downstream still dials the tailnet: the `/identify`
probe, and then `https://<fqdn>` for pairing callbacks, health polls and proxied requests. Two
consequences are worth knowing before you expect a device to appear:

- **A device Portal knows only by LAN address is not listed.** `tailscaleDns` is the only field read
  off a Portal row, so a device without one is skipped before anything is normalized — `lanIp`,
  `lanUrl`, `hubUrl` and `tailscaleIp` are never consulted. `normalizePeerFqdn` is the second net,
  refusing an IP literal should Portal ever put one in that field, because such a name could not
  survive the `peers/pair` the row exists to feed. That Hub is paired with by address and a PIN
  instead, which is the route that does learn a name.
- **A Portal name that is not on this Hub's tailnet is dropped before the probe** (when this Hub has
  joined one), not offered. Listing it would only move the failure to the pairing call. Pooling
  across networks would be a transport change — probing and pairing over Portal's `hubUrl` — not a
  discovery one, which is why neither `hubUrl` nor `lanUrl` is read here.

A Portal-sourced entry carries `source: 'portal'`; a tailnet entry carries no `source` at all, and
absence is the only encoding of "the tailnet named this". The UI and the CLI read only `mdns` (and
`verified: false`), to withhold the **Pair** action. They render a tailnet row and a Portal row the
same way, without saying which directory named it.

**This route is not pollable, and nothing on a polling path may start calling it.** Every directory
probes: one `/identify` per unpaired candidate, a Portal dispatch call, and a Tailscale OAuth
exchange when a credential is configured. Only a Hub that is disconnected from its tailnet, without
an Admin API credential, and without a Portal registration issues none of those calls here (with LAN
discovery on, it still sends an mDNS query). That is why `getPoolStatus` never touches it.

## What the check-in tells Portal about your pool

A registered Hub reports its pool on its [check-in](portal-check-in.md), so that Portal can show which
of your devices share models, and which models. The field is `ai_pool`, and
`HubPoolPortalReportService` builds it. `hub-pool-portal-report.service.test.ts` tests these rules.

```json
"ai_pool": {
  "peers": [{ "device_id": "<the peer's Portal device id>", "status": "connected" }],
  "models": ["llama3.2:3b", "qwen3:8b"]
}
```

| On the check-in | Meaning |
|---|---|
| An entry in `peers` | An approved pairing that isn't disabled. A pending request isn't one |
| `status` | What your Hub's row for that peer reads: `connected` or `unreachable`. See [How it fits together](#how-it-fits-together). A pairing made before Hub Pool keys gained ML-DSA-65 reads `unreachable` at once |
| `reason` | Why waiting won't bring an `unreachable` link back: `key_retired` (the pairing predates ML-DSA-65 keys), `identity_changed` (the Hub at that name has a new pool identity), or `unauthorized` (it refuses your Hub's credentials, or the two clocks disagree). Absent while waiting may still clear it |
| `models` | The names of the models your Hub offers its peers: what its healthy engines hold. `[]` means they hold none |
| No `models` | You have no such pairing, [inbound pooling](#kill-switches-three-levels-one-precedence) is off, or your Hub couldn't read its models in time |
| `"peers": []` | You have no such pairing, or pooling is off [in both directions](#kill-switches-three-levels-one-precedence) |
| No `ai_pool` field | Your Hub can't say this time: it couldn't read its peers or Portal's device list in time, or the list names none of the peers. It never means the pool is empty. Older Hubs never send the field |

Apart from Portal device ids, link states, those reasons, model names and the reply speed, your Hub
sends nothing about the pool: no tailnet names, node IDs, keys, hardware, or load. Model names go as
your engines list them. To stop your Hub sending them, switch inbound pooling off.

To find each id, your Hub matches the peer's tailnet name against the list
[Portal already gives it for discovery](#where-pairing-candidates-come-from), and reuses that list for
up to an hour while the list names every peer. A peer the list doesn't name, such as a Hub registered
to another organization, is left out. If two devices report one name, your Hub uses the one that isn't
`inactive`, and leaves the peer out if that doesn't settle it.

## Finding a peer by address

`cihub pool probe <address>` and `cihub pool pair <address> --pin <digits>` (`POST
/inference/pool/peers/probe` and `POST /inference/pool/peers/pair`) exist so that two Hubs on one LAN
can find each other without anyone having to go and create a Tailscale OAuth client first. It is
worth being precise about what each half does, because the obvious reading is wrong:

**The probe cannot name the node, and does not try.** It asks `GET /api/inference/pool/identify` at
the address and learns exactly two things: that a CI-Hub is there, and which pool protocol it speaks.
That endpoint is published through the Cloudflare tunnel and deliberately reports no MagicDNS name
(see [What `/identify` no longer says](#what-identify-no-longer-says-and-where-the-name-went-instead)),
so the probe is a *diagnostic*, not a directory lookup.

**The PIN-gated pairing exchange is what names it.** The operator mints a PIN on the other Hub
(`cihub pool pairing-pin`, ten minutes, single-use) and pairs by address with it. The PIN
authenticates the request, and the answer carries that Hub's tailnet FQDN along with its node UUID
and public key. The row is keyed on the FQDN, and from that moment the address is discarded:
pairing callbacks, the health poll and every proxied request go to `https://<fqdn>` over the
tailnet, with the same TLS check as a pairing by name. The `pair/request` itself is the exception.
It goes to whichever origin answered the probe, plain HTTP first. On the LAN API port that means the
PIN, the fresh pairing token and both Hubs' node UUIDs and public keys cross the LAN unencrypted, and
nothing but the transport vouches for the reply. Pairing by the other Hub's tailnet address
(100.x.y.z) puts WireGuard around that leg, and pairing by its tailnet name puts TLS around it. The
name in the reply has to be on this Hub's tailnet, a row that holds the key from that reply accepts
`/pair/confirm` only when it is signed with that key, and `cihub pool pair` prints the name it got,
so check it is the Hub you meant. Because the row is keyed on the FQDN, `normalizePeerFqdn` still
refuses IP literals for anything that gets *stored*.

**What the pairing request carries.** `cihub pool pair <address>` sends it to the address you typed.
It carries the PIN, a token this Hub minted for the pairing, this Hub's tailnet name and display name,
and this Hub's identity claim. The Hub re-checks that every address the name resolves to is private
before it sends, and it refuses to pair by address unless it has a tailnet name of its own, since the
other Hub's approval callback dials that name. Type only the address of a Hub you operate. This Hub
creates its row only after the answer arrives, so a request that fails leaves no row here.

```
on hub-b:  cihub pool pairing-pin          # six digits, ten minutes
on hub-a:  cihub pool probe 192.0.2.42   # optional: confirm something is there
on hub-a:  cihub pool pair 192.0.2.42 --pin 123456
on hub-b:  cihub pool peers && cihub pool approve <id>
```

Consequences worth knowing:

- **A probed address is never remembered as a pairing candidate.** Every entry in
  `GET peers/discoverable` was named by a directory that authenticated this Hub before answering —
  the tailnet control plane or the CI Portal registry — because pairing from that list means handing
  a `nodeFqdn` to `peers/pair`. Holding unnamed rows there would mean a second identity space beside
  `node_fqdn`, keyed on something an unauthenticated responder chose — exactly what the peer table
  refuses to do everywhere else. Pairing by address is a single operator act, not a directory entry.
- **A Hub on an older pool protocol cannot be paired with by address.** It ignores the PIN and
  answers `{ received: true }`, so it can never disclose a name. The probe reports that up front
  rather than letting the operator discover it from a failed pairing; pair by MagicDNS name instead.
- **A Hub cannot pair with itself**, and the *receiver* is what enforces it — it is the one party
  that knows its own name for certain, and refusing there is what stops a self-probe leaving a
  phantom inbound request behind.
- The probe refuses any address that is not RFC1918, CGNAT or IPv6 ULA, and a hostname is refused if
  *any* address it resolves to is public. Loopback and link-local are refused too — `169.254.0.0/16`
  contains the cloud metadata endpoint. (`isPrivateOrLocalIp`, which allows both, is for
  `InternalNetworkGuard`, whose question is "did this come from inside".) The check is re-run before
  the pairing request, because that is the call that actually carries a credential outbound.
- With no explicit port, it tries the Hub's own `API_PORT` when that is a valid port, then 5002, then 3000. It cannot know the published
  port: every compose file sets `API_PORT: 5002` in the container's own environment while publishing
  `${API_PORT:-5002}` on the host, so a Hub that moved its published port has to be named as
  `<address>:<port>`.

**Inbound pairing checks the tailnet suffix even with no OAuth credential.** `receivePairingRequest`
refuses a `fromNodeFqdn` that is not a name on this node's own tailnet, read from the local Tailscale
CLI. Previously the whole membership check was skipped whenever the Admin API was unconfigured —
which is exactly the credential-less configuration this feature creates. A Hub that has not joined a
tailnet at all still accepts pairing, since it has nothing to compare against.

## A claimed UUID is not an identity

There is exactly **one** node UUID per Hub, and it is the persisted one described under
[Peer identity](#peer-identity-pin-pairing-and-signed-requests) — minted into `hub_pool_identity`
alongside the Ed25519 keypair, reported to paired peers on the authenticated `/capabilities`
response, and stored by them as `hub_pool_peer.peer_node_uuid`. Discovery and trust deliberately do
not have separate answers to "who is this node": a second, differently-derived UUID would make
"renamed" and "different machine" indistinguishable again, which is the exact problem the column
exists to solve.

The rule that keeps that true is that **nothing unauthenticated supplies a UUID on the by-name
path**. On the by-address path, the UUID in the reply to `pair/request` is only as trustworthy as the
transport that carried it (plain HTTP on the LAN API port). That is why that row needs a
`/pair/confirm` signed with the matching key, and why the other Hub's operator compares fingerprints
before approving. `/identify` reports no UUID, so there is no such thing as a "claimed" node UUID for
the Hub to carry around and be careful with — the type that used to exist for one was removed rather
than left as a field nothing could ever fill. Every value that reaches `peer_node_uuid` came from a
route `PoolPeerGuard` authenticated, from a `pair/request` that carried a valid PIN, or from the
reply to this Hub's own `pair/request`.

The same asymmetry runs the other way: `peer_node_uuid` is only ever written together with the public
key that makes it verifiable. A UUID with no key beside it would be a lookup key the guard could
resolve and then refuse — a half-pinned row that reads as identity and is not.

## Endpoints an app sees through the proxy

Apps using `hub_integration.inference` get `CI_LLM_BASE_URL`, `OLLAMA_HOST` and `CI_OLLAMA_EMBED_HOST` pointed at the pool proxy, so it has to answer both protocols. An editor or SDK holding an `inference` key sees the same routes from outside the appliance (see [Use your Hub from your editor](editor-inference.md)):

| Routed across the pool (body carries `model`) | Listed for the pool | Answered by this node |
|---|---|---|
| `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings` | `GET /v1/models` | |
| `POST /api/generate`, `/api/chat`, `/api/embeddings`, `/api/embed` | `GET /api/tags` | `GET /api/ps`, `GET /api/version`, `POST /api/show` |

The two listing routes name this node's engines' models plus the model names its peers advertise; see [What the listing endpoints answer for](#what-the-listing-endpoints-answer-for). The three routes in the last column ask this node's engines only, except that `/api/show` falls back to a peer, as the next paragraph says. Only chat, completions and embeddings are pooled. The OpenAI-compatible `/api/inference/v1` routes also hand those three to the pool whenever a peer is connected, but their models list, speech and transcription, and image generation are never pooled: this node's own router answers them.

`POST /api/show` is served by this node's engines first. When none of them holds the model, it is asked of a connected peer that does, through that peer's `local/api/show` route — which is what lets an `auto` resolved to a peer-only model be described at all. A peer on a build without that route answers 404, and the caller gets the same 502 as before — so when rolling this out, upgrade the nodes that hold the pool's `auto` model before the nodes that do not, or an app on `auto` there (OpenClaw) cannot describe its model until they are. A peer that has not sent response headers within 15 s is skipped for the next one: the engine answers `/api/show` in under 0.3 s on every node measured, and the lookup would otherwise wait out the 300 s completion budget per stalled peer. On the asking Hub the lookup opens no routing-log row and adds nothing to the peer's queue depth.

`POST /api/pull` and the other model-management natives are deliberately absent — pulling a model is a node-local administrative action, not something the pool should silently perform on whichever machine answered.

## What the listing endpoints answer for

`GET /v1/models` and `GET /api/tags` answer for the **pool**, not for this node: what this node's own
backends list, plus every model a connected peer reports in its cached capabilities. A model the
listing names is a model the ranker can place, because both read the same snapshot — the one the
health poll refreshes every `poolHealthPollSeconds`. Merging costs no extra network call.

A peer publishes model *names* and nothing else, so a model no local engine holds has no size,
digest, or modified time to report. Those fields are emitted empty or zero rather than invented, and
`owned_by` is `hub-pool` on the OpenAI side, so a client that reads the field can tell the two apart.

A Hub whose own engines are down or absent now answers these two routes from its peers instead of
`502`. The 502 remains for the case where neither this node nor any peer has anything.

This node's half is every backend the health snapshot calls healthy, asked in parallel. The snapshot
can be a poll old, so an engine that has stopped answering since is not waited for. Each backend gets
2.5 s from the start of the listing (`LOCAL_LISTING_DEADLINE_MS`). If another has answered by then,
one still silent is left out of that listing, its request is aborted, and a debug line names it.
When none has answered by then, the first to answer is used and the rest are left out. A working
engine answers in milliseconds: Ollama and Lemonade took at most 2.2 ms on two fleet nodes on
2026-09-30. With one healthy backend there is nothing to merge, and it is waited for as before.

Ranking is not consulted here. The listing answers "what may I ask for", not "where would it run" —
`X-Hub-Pool-Served-By` on the response to the actual request answers the second.

`/api/ps`, `/api/version`, and `/api/show` are still local-only, and deliberately: the first two are
questions about *this machine*, so another node's answer would not be an addition to them, and
`/api/show` already falls back to a peer wholesale rather than blending.

## Explicit context-tier model IDs

Pool model listings add suffixed IDs such as `qwen4:35b-a3b@ctx-256k` for a pulled chat model when
its model window and at least one serving node's advertised `maxNumCtx` support that tier. The
supported suffixes are `@ctx-64k`, `@ctx-128k`, `@ctx-256k`, `@ctx-512k`, and `@ctx-1m`. A request
using a tier ID is forwarded with the base model name and `options.num_ctx` set to the tier. The
pool removes lower-cap candidates for these explicit IDs; if none remain, it returns `503` with code
`context_tier_unavailable` instead of sending the request to a smaller-window node. These IDs are
supported on `/v1/chat/completions`, `/api/chat`, and `/api/generate`; other endpoints reject them.
Untiered model IDs keep their existing routing and failover behavior.

## Known limitations (v1)

- Peer health is polled on an interval (`poolHealthPollSeconds`, 30s by default) rather than pushed, so a peer that just went down may still be offered as a candidate until the next poll — the per-request failover is what actually protects a live request in that gap.
- The routing log holds the last 200 decisions (up to 10,000 with `HUB_POOL_ROUTING_LOG_SIZE`) in memory and is gone on restart; `summary.bootId` says when that happened. Per-request attribution no longer depends on it — the [`X-Hub-Pool-Served-By` response header](#operator-status-and-routing-log) names the serving node to the caller — but there is still no persisted history of *anything* else: no pairing lifecycle (rejected and expired rows are hard-deleted), no per-peer request totals, and no record of why a peer became unreachable beyond the current strike count and the in-memory `probeFailure` verdict (see [A peer whose identity changed](#a-peer-whose-identity-changed)), which a restart clears.
- A routing-log row records two latency figures: `durationMs`, the time to the first response headers, and `totalMs`, the time to the end of the body relayed to the caller. It carries token counts in `usage` only when the engine's response held them: Ollama's final line, or an OpenAI-compatible `usage` object, which on a streamed request the proxy asks for by adding `stream_options.include_usage`. A response in a dialect the proxy does not recognise leaves `usage` null, and counts are never estimated from time or size. The body reaches the caller byte for byte, and no tokens-per-second figure is recorded on the row.
- Queue depth is the only load signal that comes from counting requests. [Measured throughput](#throughput-aware-placement) and [local engine contention](#local-engine-contention) also reorder candidates by default, and each has an environment kill switch (see [Required configuration](#required-configuration)). The [GPU-pressure band](#gpu-pressure-a-second-load-signal-amd-only-and-off-by-default) covers the case queue depth cannot see — a GPU busy with work that never went through the pool — but it is AMD-only, needs a `/sys` mount this repo does not ship, and `poolPressureWeight` defaults to `0`. Until an operator turns both on, a peer whose card is saturated by ComfyUI still reports an empty queue. Reported hardware tier only breaks ties between equally queued peers; it does not deprioritize a slow GPU that happens to be idle.
- Queue depths are per-process and reset when a Hub restarts, so for the first moments after a restart every node looks idle to itself. The peer-side freshness rule covers the other direction (a peer that has gone quiet ranks as mid-load), but nothing corrects a node's view of its own load.
- A node's model inventory is what it has on **disk**, not what is resident in VRAM — Ollama's `/api/tags`, for one, lists every pulled model. A candidate that must cold-load the model therefore ranks alongside one already holding it warm; the local head start hedges this for the common follow-up-turn case, and [prefix affinity](#prefix-affinity) — off by default — covers the session that last ran on a peer, but neither reads residency. What the inventory no longer does is hide a model the node cannot load **at all**: see the note below.

## When a node lists a model it cannot actually serve

Cold-start is the mild version of this. The severe one was found on a fleet node, which answered `GET /api/tags` with 200 and `gemma3:1b` in the list while every `POST /api/generate` for that model returned HTTP 500 `model failed to load, this may be due to resource limitations or an internal error`. Selecting candidates on the inventory alone made that node a first-choice destination for a model it failed **every** request for, and the same claim went out to every peer as this node's advertised capabilities.

Nothing cheap distinguishes that node from a healthy one. The only proof a model can be served is serving it, and generating on each health poll would pull every listed model into VRAM on the poll cadence — so the evidence is taken from the requests that were going to run anyway:

- A local candidate that answers **5xx** is reported back to the engine that produced it. 408 and 429 are not: they are the engine talking about its queue, not about the model, and treating load shedding as incapacity would turn a busy minute into an outage. A peer's 5xx is not either — a peer corrects its own capabilities, and the relayed status says nothing about which of *its* backends failed. Nor is a 500 whose body is an engine's verdict on the request (see [A request no node can serve](#how-it-fits-together)), on this node or on a peer serving a forward: without that exemption, an agent that sends one malformed turn twice in five minutes would withhold a model that serves every well-formed request, on every node the turn reaches. A chat template that would not render still counts, because the node's own copy of the model can be what is broken.
- Two such observations within five minutes withhold that **one model on that one backend** from routing, first for 60s, doubling to a 15-minute ceiling if the model keeps failing when it is re-offered. Withholding is never permanent: the entry expires, the model is offered again, and the next request is the re-probe.
- A rejected explicit `loadModel` is decisive on its own — that request asks the engine to do nothing but load the model. A *connection* failure is not: that is the whole daemon being unreachable, which the health check already reports.
- Anything proving the model runs — a completed request, a successful load, or Ollama reporting it resident in `/api/ps` — clears the record and the backoff outright. `/api/ps` is read only while something is withheld, so an untroubled node's health poll is still a single request.

Only routing reads this. `modelsLoaded` keeps its meaning as the on-disk inventory, so the installed badge and the model puller still see a model that is present but currently unloadable — the same distinction, exposed to the pool as `unservableModels`.

## When a node runs the model and the Hub cannot see the engine

The other way a listed model earns a 502 is that the Hub never saw it listed. The Hub probes its engines **from inside its container**, at `OLLAMA_URL`, `OMLX_URL`, `VLLM_URL`, and `LEMONADE_URL` (defaults: `http://host.docker.internal:<port>`), or at the decode and encode endpoints the operator typed, and an engine the operator started on the host is only a candidate if that probe answers. On the September 2026 fleet it did not, on six of fifteen nodes, for two reasons that look identical from the outside:

- **A firewall that only knows Ollama.** ufw allowed the Docker bridge to reach `:11434` and nothing else, so vLLM on `:8000` timed out from the container and worked from everywhere else.
- **An engine published on the tailnet address only.** A Lemonade server published on `100.x.y.z:13305` refuses `host.docker.internal`; the fix is to point the env var at the tailnet address, which the Hub container can reach.

The 502 for that case used to read `No pool node currently has model "X" available.` — true of the pool's view, and wrong about where to look. It now carries the container's-eye view of every local backend: `localBackends` in the body lists each backend's probed URL, whether it answered, the error, and `probedMsAgo` — how old that answer was when the request read it, because placement can read a snapshot rather than a live probe (next section). An operator who has just fixed a firewall rule and still sees `running: false` with a `probedMsAgo` of 8000 is looking at the answer from before the fix; one with `probedMsAgo: 0` is not.

### Placement reads a snapshot, not a live probe

An unreachable engine used to cost more than a missing candidate. Every pooled request ran a live health check on all six local backends before it could rank, each with a 5 s transport timeout, and a firewall that **drops** the container's SYN rather than refusing it holds that probe for the full 5 s. On the September 2026 fleet four of fifteen nodes did exactly that, and every pooled request entering them measured a flat 5.0 s to first byte (5035–5200 ms) against 22–100 ms once the port answered — for engines that were never going to serve the request.

Placement can now rank from a per-backend health snapshot, refreshed stale-while-revalidate the way this node's own inventory already is for peers' health polls. It is **off by default** (`poolProbeSnapshotTtlMs: 0`), the same way `poolPressureWeight` is: a node that takes this image with its settings untouched probes live on every request exactly as before, so it is a valid control for the one node where the snapshot is switched on. Turn it on per node:

```bash
curl -X PATCH .../api/inference/pool/settings -d '{"poolProbeSnapshotTtlMs": 10000}'
```

With a TTL set, each backend's answer is in one of three states:

- **Fresh** (younger than `poolProbeSnapshotTtlMs`): served as is. A request costs no probe.
- **Stale** (past the TTL, within a further 60 s): served as is, and a refresh runs behind the caller. The request after that reads what it found.
- **Cold** (nothing cached, or older than that): the request starts the probe and waits for it — but only up to a placement budget of **500 ms**, shared across every cold backend in the read. A backend that has not answered by then is ranked `running: false` with an error saying so, and the probe keeps running in the background; when it lands, the next request reads the real answer. The next request never waits the budget again for the same engine — a dropped port costs one half-second read per TTL, not 5 s per request.

The snapshot changes **when** an engine's answer is read, never what an answered probe means: with every probe answering, the candidate list is the one live probes produced, in the same order. What it costs is lag on three events, each bounded by one TTL: an engine coming up is offered after the next refresh; an engine going down is offered until then (the per-request failover already covers a candidate that fails on contact); and a [serving quarantine](#when-a-node-lists-a-model-it-cannot-actually-serve) that the engine clears on its own — the `/api/ps` check inside its health poll, a direct `loadModel` — is seen one refresh late. A quarantine the proxy itself records is not late at all: the 5xx that withholds a model, and the success that releases one, drop that backend's snapshot on the spot, so the very next request re-probes it rather than offering a model the node just failed.

`poolProbeSnapshotTtlMs: 0` is the build before the snapshot existed, stall included. 10 s is the value to validate at: it sits under the 20 s this node's own inventory is cached for when it answers a peer's health poll, so a local candidate is never staler than the same node's advertisement to the rest of the pool. Raise it on a node whose engines rarely change and whose requests are frequent; there is little reason to go lower once it is on, since a request arriving inside the TTL pays nothing either way.

### Two engines on port 8000

`vllm` and `omlx` both default to host port 8000, and every OpenAI-compatible server answers `GET /v1/models`, so a health check built on that route cannot tell whose server it reached. The probe reads `owned_by`. Ollama answering is Ollama. A server that names another engine is reported `running: true, healthy: false`. A server that does not name itself is left alone.

## Start a voice turn

For a short spoken question, an app can start processing its instructions while the visitor is talking. Use this only when the pool advertises a single `ci-avatar-selective-35b-a3b` worker with the speech extension enabled. Ordinary text chat and the default backend stay unchanged.

Import `beginSpeechTurn` from `@ci-hub/common/types`. Supply a fetch function bound to the authenticated Hub origin with inference access. Call the helper once when voice activity begins. Wait for a final transcript before committing. A failed or cancelled recognition should release the turn immediately.

```ts
const turn = beginSpeechTurn(hubFetch, 'Give one short, useful answer.');
try {
  const transcript = await recognizeSpeech();
  if (transcript.trim()) {
    const response = await turn.commit(transcript);
    await playStream(response);
  }
} finally {
  await turn.cancel();
}
```

Start, commit and cancel use `POST /api/inference/pool/v1/chat/completions` with the same random `X-Hub-Pool-Session` value. By default, start sends just the system instructions. A listening receipt contains a one-time ticket. Commit includes the identical prefix, final user message and ticket. It returns a streamed chat completion. Cancellation before commit frees the slot. During playback it aborts the client stream.

To include conversation context, pass up to eight completed user and assistant pairs in order. The client copies only roles and text. It sends that history at speech onset, before recognition finishes, so include only turns the user has authorized for this worker. Keep the full formatted input within the deployed worker's token budget. The original worker accepts 512 input tokens. Check the advertised limit on other builds. Allow at most 128 output tokens and commit before the 12-second ticket expires.

```ts
const turn = beginSpeechTurn(hubFetch, instructions, 100, {
  history: [
    { role: 'user', content: 'What should I plant?' },
    { role: 'assistant', content: 'Try parsley.' },
  ],
  busyFallback: { send: authorizedChatFetch, model: selectedChatModel },
});
```

The optional fallback needs a second, explicitly approved chat destination. Only enable it if the instructions, history and final transcript can go there. The worker must refuse **start** with HTTP 409 and `{"error":{"code":"voice_slot_busy"}}` before it assigns a ticket. This response describes a single occupied voice slot. A general rate limit can instead become an upstream error during pool failover.

`turn.ready` reports whether a primary ticket was acquired. Even if it returns false, call `turn.commit(transcript)` once on successful recognition to use a configured fallback or surface the original error. On that specific capacity refusal, commit starts a fresh ordinary chat stream with a new session and no ticket. A cancelled or blank turn sends no transcript. The helper never retries a claimed ticket, an ambiguous conflict, a timeout, an authorization failure or a general upstream error. Without a fallback, let the user retry. Keep tickets and message bodies out of logs. The protocol sends text only. Recognition and playback belong to the caller.
