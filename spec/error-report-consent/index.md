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

Two readers decide whether reporting is on. Both look only at `CI_LOCAL_ONLY`, `CI_TELEMETRY` and the choice; the DSN is checked separately. The send gate decides whether the Hub's own events leave. The answer is what the backend's pre-check and `GET /api/config/telemetry` return, and the browser asks that endpoint before it reports. Both readers read the choice from `state/settings.json` through the same reader and the same one-second cache, and neither keeps a copy of its own.

One saved choice gives one answer, and no other input turns reporting on. `ALLOW_ERROR_MONITORING` is not a choice, so boot does not read it: `envOn` in the model is an input that is accepted and ignored. A reset, or a cleared choice, clears the answer as well, so the next answer and the next capture both read as unset. A settings file damaged or removed while the Hub runs is modelled by `damageChoice`: it reads as unreadable, and both backend readers turn off with it. The model treats the one-second read cache as instant. In the Hub the backend readers follow a damaged file within that second; the browser's copy of the answer refreshes at most once a minute.

```quint
type SavedChoice = On | Off | Unset | Unreadable

type Consent = {
  localOnly: bool,
  offSwitch: bool,
  envOn: bool,
  choice: SavedChoice,
}

pure val initial: Consent = {
  localOnly: false,
  offSwitch: false,
  envOn: false,
  choice: Unset,
}

pure def sendGate(s: Consent): bool =
  not(s.localOnly) and not(s.offSwitch) and s.choice == On

pure def answerGate(s: Consent): bool =
  not(s.localOnly) and not(s.offSwitch) and s.choice == On

pure def restartWith(s: Consent, localOnly: bool, offSwitch: bool, envOn: bool): Consent =
  { ...s, localOnly: localOnly, offSwitch: offSwitch, envOn: envOn }

pure def saveChoice(s: Consent, enable: bool): Consent =
  { ...s, choice: if (enable) On else Off }

pure def damageChoice(s: Consent): Consent =
  { ...s, choice: Unreadable }

pure def clearChoice(s: Consent): Consent =
  { ...s, choice: Unset }

pure def alwaysReadersAgreeWithSendGate(s: Consent): bool =
  answerGate(s) == sendGate(s)

pure def alwaysSavedChoiceIsTheOnlyOn(s: Consent): bool =
  not(answerGate(s)) or s.choice == On

pure def alwaysEnvNeverTurnsOn(s: Consent): bool =
  not(s.envOn and s.choice != On) or not(answerGate(s))

pure def sometimesBothAllow(s: Consent): bool =
  answerGate(s) and sendGate(s)

pure def sometimesDamagedHeldOff(s: Consent): bool =
  s.choice == Unreadable and not(answerGate(s)) and not(sendGate(s))
```

### Setup asks for the choice once, and only where an answer counts

While the chosen apps install, setup asks whether the Hub may send reports. It asks only when no choice is saved, the person may change the Hub's settings, the Hub isn't in demo mode, and neither local-only mode nor the off switch forbids reports. Anything setup can't find out is a reason not to ask.

Neither answer is chosen in advance. Finishing, leaving or reloading setup without an answer saves nothing, so the choice stays unset and counts as off. An answer saves the same choice as the switch in Settings, and it can still be changed while the question is open. Setup that is run again after an answer doesn't ask.

```quint
type SavedChoice = On | Off | Unset | Unreadable

type SetupQuestion = {
  choice: SavedChoice,
  mayManage: bool,
  demoMode: bool,
  localOnly: bool,
  offSwitch: bool,
  asked: bool,
  answered: bool,
  decidedChoice: SavedChoice,
}

pure val initial: SetupQuestion = {
  choice: Unset,
  mayManage: true,
  demoMode: false,
  localOnly: false,
  offSwitch: false,
  asked: false,
  answered: false,
  decidedChoice: Unset,
}

pure def shouldAsk(choice: SavedChoice, mayManage: bool, demoMode: bool, localOnly: bool, offSwitch: bool): bool =
  choice == Unset and mayManage and not(demoMode) and not(localOnly) and not(offSwitch)

pure def openSetup(s: SetupQuestion, mayManage: bool, demoMode: bool, localOnly: bool, offSwitch: bool): SetupQuestion =
  { ...s, mayManage: mayManage, demoMode: demoMode, localOnly: localOnly, offSwitch: offSwitch, asked: shouldAsk(s.choice, mayManage, demoMode, localOnly, offSwitch), decidedChoice: s.choice }

pure def answer(s: SetupQuestion, enable: bool): SetupQuestion =
  { ...s, choice: if (not(s.asked)) s.choice else if (enable) On else Off, answered: s.answered or s.asked }

pure def closeSetup(s: SetupQuestion): SetupQuestion =
  { ...s, asked: false }

pure def alwaysAskedOnlyWhereAnAnswerCounts(s: SetupQuestion): bool =
  not(s.asked) or (s.decidedChoice == Unset and s.mayManage and not(s.demoMode) and not(s.localOnly) and not(s.offSwitch))

pure def alwaysUnansweredStaysUnset(s: SetupQuestion): bool =
  s.answered or s.choice == Unset

pure def sometimesAsked(s: SetupQuestion): bool =
  s.asked

pure def sometimesAnsweredNo(s: SetupQuestion): bool =
  s.answered and s.choice == Off
```
