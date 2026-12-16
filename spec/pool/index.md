# Hub Pool Fail-Closed Routing

## Story: Fail-closed pool inference routing and readiness gating

> As an appliance operator, I want Hub Pool inference and setup readiness to fail closed when local or pool capacity is unavailable and cloud fallback is disabled, never silently routing prompts off-appliance or marking unverified peers pairable.

### Fail closed when local and pool backends are down and cloud fallback is off

Local healthy backends serve requests first; healthy, enabled, connected pool peers serve overflow when outbound routing is active; cloud fallback is only reachable when explicitly enabled, so when local and pool capacity are unavailable and cloud fallback is off, routing fails closed instead of leaving the appliance.

```quint
type RoutingOutcome = Pending | ServedLocal | ServedPeer | FailedClosed | ServedCloud

type PoolRoutingState = {
  localHealthy: bool,
  servablePeerAvailable: bool,
  cloudFallbackEnabled: bool,
  outcome: RoutingOutcome,
}

pure val initial: PoolRoutingState = {
  localHealthy: true,
  servablePeerAvailable: false,
  cloudFallbackEnabled: false,
  outcome: Pending,
}

pure def markLocalUnhealthy(s: PoolRoutingState): PoolRoutingState =
  { ...s, localHealthy: false, outcome: Pending }

pure def canServeLocal(s: PoolRoutingState): bool =
  s.localHealthy

pure def serveLocal(s: PoolRoutingState): PoolRoutingState =
  { ...s, outcome: ServedLocal }

pure def canServePeer(s: PoolRoutingState): bool =
  not(s.localHealthy) and s.servablePeerAvailable

pure def servePeer(s: PoolRoutingState): PoolRoutingState =
  { ...s, outcome: ServedPeer }

pure def canFailClosed(s: PoolRoutingState): bool =
  not(s.localHealthy) and not(s.servablePeerAvailable) and not(s.cloudFallbackEnabled)

pure def failClosed(s: PoolRoutingState): PoolRoutingState =
  { ...s, outcome: FailedClosed }

pure def canServeCloud(s: PoolRoutingState): bool =
  not(s.localHealthy) and not(s.servablePeerAvailable) and s.cloudFallbackEnabled

pure def serveCloud(s: PoolRoutingState): PoolRoutingState =
  { ...s, outcome: ServedCloud }

pure def alwaysFailClosedWhenCloudOff(s: PoolRoutingState): bool =
  (s.outcome != ServedCloud or s.cloudFallbackEnabled) and
  (s.outcome != ServedLocal or s.localHealthy) and
  (s.outcome != ServedPeer or s.servablePeerAvailable)

pure def sometimesServingLocally(s: PoolRoutingState): bool =
  s.outcome == ServedLocal

pure def sometimesFailingClosed(s: PoolRoutingState): bool =
  s.outcome == FailedClosed
```

### Unverified LAN discoveries and unreachable or disabled peers never receive work

Setup discovery separates verified directory peers from unauthenticated LAN mDNS advertisements, and pool model aggregation excludes unreachable peers, disabled peers, and unhealthy backends so unavailable capacity is never advertised or selected.

```quint
type PeerGateState = {
  verified: bool,
  connected: bool,
  enabled: bool,
  pairable: bool,
  servable: bool,
}

pure val initialPeerGate: PeerGateState = {
  verified: false,
  connected: false,
  enabled: false,
  pairable: false,
  servable: false,
}

pure def canMarkPairable(p: PeerGateState): bool =
  p.verified

pure def markPairable(p: PeerGateState): PeerGateState =
  { ...p, pairable: true }

pure def canMarkServable(p: PeerGateState): bool =
  p.connected and p.enabled

pure def markServable(p: PeerGateState): PeerGateState =
  { ...p, servable: true }

pure def alwaysUnverifiedExcluded(p: PeerGateState): bool =
  not(p.pairable) or p.verified

pure def alwaysUnservableExcluded(p: PeerGateState): bool =
  not(p.servable) or (p.connected and p.enabled)
```

## Story: Explicit context-tier model listings

> As an OpenAI-compatible client user, I want separate model IDs for supported context tiers so I can choose a larger window deliberately, and the pool must route that request only to a node that advertises enough context.

### Rule: Publish only supported aliases

The pooled `GET /v1/models` and `GET /api/tags` listings and the editor `GET /api/inference/v1/models` listing publish an `@ctx-64k`, `@ctx-128k`, `@ctx-256k`, `@ctx-512k`, or `@ctx-1m` alias only when the model's own context window and a servable Ollama cap support it. A node-wide cap on Lemonade or another backend does not establish that it can honor `options.num_ctx`. A tracked editor row names its catalog ID, but its tier alias names the Ollama engine ID that inference routing accepts. The catalog's model window applies to both implicit and explicit `:latest` engine spellings.

```quint
type ContextTierListing = {
  modelWindow: int,
  availableCap: int,
  requestedTier: int,
  canHonorTier: bool,
  advertised: bool,
}

pure def canAdvertiseTier(s: ContextTierListing): bool =
  s.modelWindow >= s.requestedTier and s.availableCap >= s.requestedTier and s.canHonorTier

pure def alwaysAdvertisedTierSupported(s: ContextTierListing): bool =
  not(s.advertised) or canAdvertiseTier(s)
```

### Rule: Preserve the requested tier when routing

A request using an alias sends the base model ID with `options.num_ctx` set to the tier. The pool admits only Ollama candidates whose advertised `maxNumCtx` is at least the selected tier. A known base model window below the tier rejects a directly typed alias. On `/v1/chat/completions`, a request Ollama's native chat adapter cannot translate is rejected before dispatch, because an OpenAI-compatible fallback would drop `num_ctx`. If no node can serve the tier, the request fails with a context-tier error. Untiered model IDs keep their existing routing behavior.

```quint
type ContextTierRoute = {
  selectedTier: int,
  candidateCap: int,
  canHonorTier: bool,
  routed: bool,
  failedClosed: bool,
}

pure def canRouteTier(s: ContextTierRoute): bool =
  s.candidateCap >= s.selectedTier and s.canHonorTier

pure def alwaysNoTierDowngrade(s: ContextTierRoute): bool =
  (not(s.routed) or canRouteTier(s)) and
  (canRouteTier(s) or s.failedClosed)
```
