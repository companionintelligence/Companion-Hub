// Hub pool routing. Every change reranks. Cloud is used only when local is down
// and cloud fallback is allowed. Otherwise a ranked request is closed.
module poolFailClosed {
  type Route = None | Local | Cloud | Closed
  var localUp: bool
  var cloudAllowed: bool
  var route: Route

  def nextRoute(up: bool, cloud: bool): Route = if (up) Local else if (cloud) Cloud else Closed

  action init = all { localUp' = false, cloudAllowed' = false, route' = None }
  action setLocal(up: bool): bool = all { localUp' = up, cloudAllowed' = cloudAllowed, route' = nextRoute(up, cloudAllowed) }
  action setCloud(allowed: bool): bool = all { localUp' = localUp, cloudAllowed' = allowed, route' = nextRoute(localUp, allowed) }
  action step = any { setLocal(true), setLocal(false), setCloud(true), setCloud(false) }

  invariant localWhenUp = (route == Local) implies localUp
  invariant cloudOnlyIfAllowed = (route == Cloud) implies (cloudAllowed and not(localUp))
  invariant closedWhenBothDown = (route == Closed) implies (not(localUp) and not(cloudAllowed))
}
