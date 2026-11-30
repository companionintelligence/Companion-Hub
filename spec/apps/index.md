# App Lifecycle

## Story: Single active lifecycle transition per app

> As an appliance operator, I want each app to serialize install, start, stop, and uninstall transitions so concurrent commands never corrupt container state.

### At most one transition runs per app and only installed apps start

Installing creates a stopped app; starting requires stopped; stopping requires running; uninstalling requires stopped.

```quint
type AppStatus = Missing | Stopped | Running
type HubState = { status: AppStatus, busy: bool }

pure val initial: HubState = { status: Missing, busy: false }

pure def canInstallApp(s: HubState): bool = s.status == Missing and not(s.busy)
pure def installApp(s: HubState): HubState = { status: Stopped, busy: false }

pure def canStartApp(s: HubState): bool = s.status == Stopped and not(s.busy)
pure def startApp(s: HubState): HubState = { status: Running, busy: false }

pure def canStopApp(s: HubState): bool = s.status == Running and not(s.busy)
pure def stopApp(s: HubState): HubState = { status: Stopped, busy: false }

pure def canUninstallApp(s: HubState): bool = s.status == Stopped and not(s.busy)
pure def uninstallApp(s: HubState): HubState = { status: Missing, busy: false }

pure def alwaysIdleOrSingleActive(s: HubState): bool =
  not(s.busy) or s.status != Missing

pure def sometimesRunning(s: HubState): bool = s.status == Running
```
