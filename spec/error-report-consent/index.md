# Error Report Consent

## Story: Error reports leave the Hub only with consent

> As the person who runs a Companion Hub, I want error reports to leave it only when my saved choice is on and no local-only or off switch forbids it, so that a missing or unreadable choice never sends one.

### Reports leave only when local-only and the off switch allow it and the saved choice is on

A report is decided when it is captured. It leaves the Hub only when a Sentry DSN is set, local-only mode is not set (`CI_LOCAL_ONLY`), the off switch is not set (`CI_TELEMETRY`) and the saved choice is on. Each capture keeps the inputs its decision used, so a later change cannot alter what an earlier decision is checked against.

```quint
type SavedChoice = On | Off | Unset | Unreadable

type ReportGate = {
  dsnSet: bool,
  localOnly: bool,
  offSwitch: bool,
  choice: SavedChoice,
  sentLast: bool,
  decidedLocalOnly: bool,
  decidedOffSwitch: bool,
  decidedChoice: SavedChoice,
}

pure val initial: ReportGate = {
  dsnSet: true,
  localOnly: false,
  offSwitch: false,
  choice: Unset,
  sentLast: false,
  decidedLocalOnly: false,
  decidedOffSwitch: false,
  decidedChoice: Unset,
}

pure def sendAllowed(s: ReportGate): bool =
  s.dsnSet and not(s.localOnly) and not(s.offSwitch) and s.choice == On

pure def captureReport(s: ReportGate): ReportGate =
  { ...s, sentLast: sendAllowed(s), decidedLocalOnly: s.localOnly, decidedOffSwitch: s.offSwitch, decidedChoice: s.choice }

pure def saveChoice(s: ReportGate, enable: bool): ReportGate =
  { ...s, choice: if (enable) On else Off }

pure def restartWith(s: ReportGate, dsnSet: bool, localOnly: bool, offSwitch: bool): ReportGate =
  { ...s, dsnSet: dsnSet, localOnly: localOnly, offSwitch: offSwitch }

pure def alwaysSentOnlyWhenPermitted(s: ReportGate): bool =
  not(s.sentLast) or (not(s.decidedLocalOnly) and not(s.decidedOffSwitch) and s.decidedChoice == On)

pure def alwaysLocalOnlyBlocksReports(s: ReportGate): bool =
  not(s.decidedLocalOnly) or not(s.sentLast)

pure def alwaysOffSwitchBlocksReports(s: ReportGate): bool =
  not(s.decidedOffSwitch) or not(s.sentLast)

pure def sometimesReportSent(s: ReportGate): bool =
  s.sentLast
```

### An unreadable or missing choice counts as off

The saved choice is on, off, unset or unreadable, and only on sends. Unset means no choice has been saved, which is the opt-in default. Unreadable means the settings file cannot be read or parsed, holds a value that is not a boolean, or was read before by this process and is now missing. Both hold reports.

```quint
type SavedChoice = On | Off | Unset | Unreadable

type ChoiceCapture = {
  choice: SavedChoice,
  sentLast: bool,
  decidedChoice: SavedChoice,
}

pure val initial: ChoiceCapture = {
  choice: Unset,
  sentLast: false,
  decidedChoice: Unset,
}

pure def captureReport(s: ChoiceCapture): ChoiceCapture =
  { ...s, sentLast: s.choice == On, decidedChoice: s.choice }

pure def saveChoice(s: ChoiceCapture, enable: bool): ChoiceCapture =
  { ...s, choice: if (enable) On else Off }

pure def damageChoice(s: ChoiceCapture): ChoiceCapture =
  { ...s, choice: Unreadable }

pure def clearChoice(s: ChoiceCapture): ChoiceCapture =
  { ...s, choice: Unset }

pure def alwaysUnreadableCountsAsOff(s: ChoiceCapture): bool =
  not(s.decidedChoice == Unreadable) or not(s.sentLast)

pure def alwaysUnsetCountsAsOff(s: ChoiceCapture): bool =
  not(s.decidedChoice == Unset) or not(s.sentLast)

pure def sometimesUnreadableHeldOff(s: ChoiceCapture): bool =
  s.decidedChoice == Unreadable and not(s.sentLast)
```

### Every reader of the choice gives the same answer as the send gate

Two readers decide whether reporting is on. Both look only at `CI_LOCAL_ONLY`, `CI_TELEMETRY` and the choice; the DSN is checked separately. The send gate decides whether the Hub's own events leave, and it reads the saved choice from disk. The answer is what the backend's pre-check and `GET /api/config/telemetry` return, and the browser asks that endpoint before it reports. The answer reads the choice held in memory since boot or the last save, and falls back to the disk read while no choice is held.

One saved choice gives one answer, and no other input turns reporting on. `ALLOW_ERROR_MONITORING` is not a choice, so boot does not read it: `envOn` in the model is an input that is accepted and ignored. A reset, or a cleared choice, clears the answer as well, so the next answer and the next capture both read as unset. Boot is modelled as reading the saved choice alone. The one-second read cache and the repair of a damaged settings file at boot are not modelled. A file damaged while the Hub runs is not modelled here either: the send gate reads it within a second, but the answer holds the choice it was given until the next save, reset or restart.

```quint
type SavedChoice = On | Off | Unset | Unreadable

type Consent = {
  localOnly: bool,
  offSwitch: bool,
  envOn: bool,
  choice: SavedChoice,
  memory: SavedChoice,
}

pure val initial: Consent = {
  localOnly: false,
  offSwitch: false,
  envOn: false,
  choice: Unset,
  memory: Unset,
}

pure def sendGate(s: Consent): bool =
  not(s.localOnly) and not(s.offSwitch) and s.choice == On

pure def answerGate(s: Consent): bool =
  not(s.localOnly) and not(s.offSwitch) and s.memory == On

pure def bootFromDisk(s: Consent): Consent =
  { ...s, memory: if (s.choice == On) On else if (s.choice == Off) Off else Unset }

pure def restartWith(s: Consent, localOnly: bool, offSwitch: bool, envOn: bool): Consent =
  bootFromDisk({ ...s, localOnly: localOnly, offSwitch: offSwitch, envOn: envOn })

pure def saveChoice(s: Consent, enable: bool): Consent =
  { ...s, choice: if (enable) On else Off, memory: if (enable) On else Off }

pure def clearChoice(s: Consent): Consent =
  { ...s, choice: Unset, memory: Unset }

pure def alwaysReadersAgreeWithSendGate(s: Consent): bool =
  answerGate(s) == sendGate(s)

pure def alwaysSavedChoiceIsTheOnlyOn(s: Consent): bool =
  not(answerGate(s)) or s.choice == On

pure def alwaysEnvNeverTurnsOn(s: Consent): bool =
  not(s.envOn and s.choice != On) or not(answerGate(s))

pure def sometimesBothAllow(s: Consent): bool =
  answerGate(s) and sendGate(s)
```
