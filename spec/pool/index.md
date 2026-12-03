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
