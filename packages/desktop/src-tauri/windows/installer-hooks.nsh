; Companion Hub — NSIS installer hooks
; Wired via `bundle.windows.nsis.installerHooks` in tauri.conf.json.
;
; The NSIS `-setup.exe` (and WinGet, whose CI-Hub manifest installs that exe) previously
; had no uninstall-time cleanup, so uninstalling the packaged build left every Hub /
; marketplace-app Docker container, volume and image running and all %APPDATA% /
; %LOCALAPPDATA% state on disk. This hook closes that gap by invoking the same shared
; cleanup script the Chocolatey/Scoop and Linux channels use.
;
; NOTE: this only covers the NSIS target. The WiX `.msi` bundle runs the same script
; via a custom action — see windows/cleanup-on-uninstall.wxs.
;
; Runs in NSIS_HOOK_PREUNINSTALL — *before* Tauri deletes $INSTDIR — so the bundled
; script is still present on disk when we call it. Best-effort: a failed cleanup never
; blocks the uninstall. The one prompt is the running-app check below, and its Cancel stops
; the uninstall before anything is removed. See distribution/scripts/uninstall-cleanup.ps1.
;
; The template is Tauri CLI 2.13.0's, pinned in the desktop workflows: the functions at the
; end of this file live in its NSIS_HOOK_PREFINISHPAGE, which older templates don't insert.
;
; Tauri's NSIS template inserts this hook at the top of `Section Uninstall`, before any
; update-mode check: an uninstaller launched with /UPDATE (un.onInit turns that flag into
; $UpdateMode, which the template only uses to keep shortcuts, the autostart entry and app
; data) would still run it. The cleanup removes the Hub's containers and images, and with
; "Delete the application data" ticked its data, so skip it entirely in update mode.
;
; A newer installer runs this uninstaller without /UPDATE when its "Already Installed" page
; is left on "Uninstall before installing", which it picks for an upgrade:
; `"<install folder>\uninstall.exe" _?=<install folder>`. 0.3.5's uninstaller, run that way by
; the 0.3.18 installer with the box ticked, deleted the Hub's data folder, its tunnel token and
; the desktop app's data. `_?=` runs the uninstaller in place, from the install folder. Started
; from Windows Settings, the Start menu, WinGet or Chocolatey it first copies itself to %TEMP%
; and runs from there.
;
; Not every in-place run replaces the app. The same version's "Already Installed" page runs it
; the same way for "Uninstall Companion Hub". Scripted uninstalls (Intune, SCCM, PDQ) pass `_?=`
; as well. Both are real uninstalls. So an installer that replaces a different version
; also writes a marker into the install folder (CI_HUB_REPLACING_MARKER, see
; CiHubHoldPreviousCleanup below). In place with that marker, the hook treats the run like
; update mode and skips the cleanup. It also clears the box's state, so the template keeps its
; own app-data folders too. Without the marker the cleanup runs as on any uninstall, box and
; all. The marker goes in NSIS_HOOK_POSTUNINSTALL, not here: the template's running-app check
; comes after this hook. Cancel there sends the installer back to "Already Installed". Next on
; that page runs this uninstaller again. It has to find the marker then too.
;
; That box is on the template's confirm page, and the template itself deletes only its own
; app-data folders when it's ticked. The hook passes it on as -DeleteAppData, so the cleanup
; also deletes the Hub's data folder, tunnel token and Docker volumes. Unticked (the default)
; they stay. A reinstall then comes back paired with its apps and data. The 2.13 template also
; ticks it for `/DELETEAPPDATA` on the command line, silent or not. Without that flag a silent
; (/S) or passive (/P) uninstall skips the confirm page and its state stays empty: the data
; stays.
;
; The template checks for a running app only after this hook. Left to that order, the
; cleanup ran with the app still open: its tray probe created hub_tailscale_state again
; seconds after the cleanup removed it, it wrote its log and window settings back into the
; folders just deleted, and cancelling the "is running" prompt stopped the uninstall after
; the data was gone. So the hook runs the template's own check first. It asks to close the
; app (or closes it when silent), Cancel ends the uninstall before anything is removed, and
; the template's check that follows finds nothing running.
;
; With the box ticked, the hook also asks the script whether the Docker engine the Hub ran on
; answers (-CheckEngine, exit code 3 when it doesn't) before anything is removed. The Hub's
; database lives in that engine. Uninstalled with the engine stopped, the files went and the
; database stayed, and the next install started with the old Hub's owner and pairing. The prompt
; lets you start Docker and retry, go on without it, or stop with everything still in place. A
; silent uninstall goes on, a passive one doesn't ask, and the cleanup logs a warning in both.

; Written by an installer that replaces a different version, holding that installer's version.
!define CI_HUB_REPLACING_MARKER ".ci-hub-replacing"

!macro NSIS_HOOK_PREUNINSTALL
  Push $0
  Push $1
  StrCmp $UpdateMode "1" ci_hub_skip_cleanup 0
  ; In place with the marker: an installer is replacing this version (see above). Keep everything.
  IfFileExists "$INSTDIR\${CI_HUB_REPLACING_MARKER}" 0 ci_hub_run_cleanup
  StrCmp $EXEDIR $INSTDIR ci_hub_keep_everything 0
  StrCmp "$EXEDIR\" $INSTDIR ci_hub_keep_everything ci_hub_run_cleanup
  ci_hub_keep_everything:
    StrCpy $1 ""
    ClearErrors
    FileOpen $0 "$INSTDIR\${CI_HUB_REPLACING_MARKER}" r
    ${IfNot} ${Errors}
      FileRead $0 $1
      FileClose $0
    ${EndIf}
    ${IfThen} $1 == "" ${|} StrCpy $1 "another version" ${|}
    DetailPrint "Companion Hub: the installer is replacing this version with $1, so the Hub's data, apps and Docker volumes stay"
    StrCpy $DeleteAppDataCheckboxState 0
    Goto ci_hub_skip_cleanup
  ci_hub_run_cleanup:
  ; A real uninstall. An installer that died after holding this version's script (see
  ; CiHubHoldPreviousCleanup below) left it as a .update-hold: put it back so the cleanup runs.
  !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPTS "$INSTDIR" 1
  ; Overwrites $0-$3 and $R0-$R3, so it comes before the script lookup below sets $0.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  ; On screen until the script ends.
  DetailPrint "Companion Hub: cleaning up, which can take a few minutes..."
  ; Tauri resource bundling can place the script nested (resources\) or flat, so check
  ; both layouts — mirrors the dual-path lookup in hub_manager.rs — and run whichever
  ; exists, preferring the nested (explicitly mapped) path. The +2 skips below jump over
  ; one StrCpy each; the only plugin call (nsExec) is reached via a label, never a counted
  ; offset (nsExec compiles to a Push plus the call, so counting over it is fragile).
  StrCpy $0 ""
  IfFileExists "$INSTDIR\uninstall-cleanup.ps1" 0 +2
    StrCpy $0 "$INSTDIR\uninstall-cleanup.ps1"
  IfFileExists "$INSTDIR\resources\uninstall-cleanup.ps1" 0 +2
    StrCpy $0 "$INSTDIR\resources\uninstall-cleanup.ps1"
  StrCmp $0 "" ci_hub_skip_cleanup 0
    StrCmp $DeleteAppDataCheckboxState "1" 0 ci_hub_engine_checked
    StrCmp $PassiveMode "1" ci_hub_engine_checked 0
  ci_hub_check_engine:
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$0" -CheckEngine'
    Pop $1
    StrCmp $1 "3" 0 ci_hub_engine_checked
    MessageBox MB_ABORTRETRYIGNORE|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "The Docker engine that ${PRODUCTNAME} runs on isn't answering, so its containers and data in Docker can't be deleted.$\n$\nTo delete them, start Docker, or open the WSL distribution it runs in, and select Retry.$\n$\nIf you select Ignore, they stay in Docker, and a later install may pick up the old data.$\n$\nIf you select Abort, the uninstall stops. Nothing has been removed yet." /SD IDIGNORE IDRETRY ci_hub_check_engine IDIGNORE ci_hub_engine_checked
    Abort
  ci_hub_engine_checked:
    ; -DeleteAppData only when "Delete the application data" is ticked (see above).
    StrCpy $1 ""
    StrCmp $DeleteAppDataCheckboxState "1" 0 +2
      StrCpy $1 " -DeleteAppData"
    ; Absolute path to system PowerShell ($SYSDIR resolves to System32, or SysWOW64 under
    ; WOW64 — both have powershell.exe) to avoid PATH/CWD hijacking during uninstall.
    ; No /TIMEOUT: when the data stays, the script waits for the databases to shut down.
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$0"$1'
    Pop $1
  ci_hub_skip_cleanup:
  Pop $1
  Pop $0
!macroend

; At the end of `Section Uninstall`, past the template's running-app check. This version is
; gone, so a marker for it is out of date. It kept the template from removing the folder, which
; goes now if nothing else is in it (in place, uninstall.exe still is).
!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$INSTDIR\${CI_HUB_REPLACING_MARKER}"
  RMDir "$INSTDIR"
!macroend

; Installing over an older version runs that version's uninstaller, with the cleanup this file
; had when it was built. That can't be changed any more. Up to 0.3.4 the cleanup deleted the
; Hub's data folder, the tunnel token and the Docker volumes on every run. From 0.3.5 it does so
; only with "Delete the application data" ticked, but it removes the Hub's and the apps'
; containers and images either way. The old hook runs the cleanup only if it finds
; uninstall-cleanup.ps1 in the install folder or its resources folder. So before the first page
; this installer moves the installed version's copy out of the way, to
; uninstall-cleanup.ps1.update-hold in the install folder. If the "Already Installed" page then
; runs the old uninstaller, it skips the cleanup and leaves all of that alone. Every release so
; far has the script in resources\; the flat layout is held too, under its own name. Next to
; the held copy it writes CI_HUB_REPLACING_MARKER with this installer's version. Uninstallers
; from 0.3.21 on look for that (see NSIS_HOOK_PREUNINSTALL). For 0.3.20 and earlier the hold is
; what keeps their cleanup from running.
;
; It holds the script and writes the marker only when the installed version differs from this
; one. For the same version the page offers "Add/Reinstall components" or "Uninstall Companion
; Hub". That uninstall is a real one. Its uninstaller already has the marker check, so nothing is
; held and the cleanup runs as on any uninstall, the box included.
;
; When the window closes the marker goes. The held copy goes too, unless the installed version
; is still there (Cancel, "Do not uninstall" with a different folder, or an install that stopped
; early): then it goes back. The install deletes both in its own folder once its own files are
; in place. It can't do that any earlier: the template's running-app check comes right after
; NSIS_HOOK_PREINSTALL. Cancel there stops the install with the old version still in that
; folder. Nothing holding data moves, so an installer that dies in between loses nothing. An
; uninstaller from 0.3.20 or earlier just skips its cleanup. A later one puts the held copy
; back and runs it. Run in place it still finds the marker the dead installer left and keeps
; everything, until the next installer start or an uninstall from Windows Settings deletes the
; marker.
;
; Not covered: the old template's own deletion of %APPDATA% and %LOCALAPPDATA%
; \computer.ci.app.hub (the desktop app's settings and WebView2 profile) when its box is
; ticked. Moving from an .msi install: the template removes it with its `msiexec /X`, which
; runs windows/cleanup-on-uninstall.wxs as on any uninstall. That removes the Hub's and the
; apps' containers and images. An .msi from 0.3.4 or earlier deletes the data as well. A
; silent install (/S, the in-app update) never runs the old uninstaller.
!define MUI_CUSTOMFUNCTION_GUIINIT CiHubHoldPreviousCleanup

; The installed version's folder, if CiHubHoldPreviousCleanup found one. Empty again once this
; install has replaced it.
Var CiHubPreviousInstallDir

!macro CI_HUB_HOLD_CLEANUP_SCRIPT SCRIPT HELD
  ${If} ${FileExists} "${SCRIPT}"
    ; A held copy left by a run that didn't finish belongs to an older version than this one.
    Delete "${HELD}"
    Rename "${SCRIPT}" "${HELD}"
    ; If another program kept it from being moved, the old uninstaller must not find it either.
    Delete "${SCRIPT}"
  ${EndIf}
!macroend

; RESTORE 1 puts the held copy back as FOLDER\NAME (unless a script is there again), 0 deletes it.
!macro CI_HUB_RELEASE_CLEANUP_SCRIPT FOLDER NAME HELD RESTORE
  ${If} ${FileExists} "${HELD}"
    ${If} ${RESTORE} == 1
    ${AndIfNot} ${FileExists} "${FOLDER}\${NAME}"
      ; An old uninstaller that stopped part way can have removed resources\ already. Rename
      ; doesn't create it.
      CreateDirectory "${FOLDER}"
      Rename "${HELD}" "${FOLDER}\${NAME}"
    ${Else}
      Delete "${HELD}"
    ${EndIf}
  ${EndIf}
!macroend

; Held outside resources\, so the old uninstaller still finds that folder empty and removes it.
!macro CI_HUB_HOLD_CLEANUP_SCRIPTS DIR
  !insertmacro CI_HUB_HOLD_CLEANUP_SCRIPT "${DIR}\resources\uninstall-cleanup.ps1" "${DIR}\uninstall-cleanup.ps1.update-hold"
  !insertmacro CI_HUB_HOLD_CLEANUP_SCRIPT "${DIR}\uninstall-cleanup.ps1" "${DIR}\uninstall-cleanup-flat.ps1.update-hold"
!macroend

!macro CI_HUB_RELEASE_CLEANUP_SCRIPTS DIR RESTORE
  !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPT "${DIR}\resources" "uninstall-cleanup.ps1" "${DIR}\uninstall-cleanup.ps1.update-hold" ${RESTORE}
  !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPT "${DIR}" "uninstall-cleanup.ps1" "${DIR}\uninstall-cleanup-flat.ps1.update-hold" ${RESTORE}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; This version's files are here now: a held copy or a marker in this folder is out of date.
  !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPTS "$INSTDIR" 0
  Delete "$INSTDIR\${CI_HUB_REPLACING_MARKER}"
  ${If} $CiHubPreviousInstallDir == $INSTDIR
    StrCpy $CiHubPreviousInstallDir ""
  ${EndIf}
!macroend

; The template inserts this at the top level after its own defines and variables, so the
; functions can read ${MANUPRODUCTKEY}, ${UNINSTKEY}, ${VERSION} and ${MAINBINARYNAME}. A
; template without this hook fails the build: MUI's .onGUIInit calls a function that doesn't
; exist.
!macro NSIS_HOOK_PREFINISHPAGE
  ; MUI's .onGUIInit calls this before the first page. .onInit has set the registry context.
  Function CiHubHoldPreviousCleanup
    Push $0
    ; The folder the "Already Installed" page runs the old uninstaller in (`_?=`).
    ReadRegStr $CiHubPreviousInstallDir SHCTX "${MANUPRODUCTKEY}" ""
    ${If} $CiHubPreviousInstallDir != ""
      ; Left by an installer that didn't get to the end.
      Delete "$CiHubPreviousInstallDir\${CI_HUB_REPLACING_MARKER}"
      ; The version the "Already Installed" page compares with this one. The template writes
      ; ${VERSION} there, so the same version is the same string.
      ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
      ${If} $0 != "${VERSION}"
        ClearErrors
        FileOpen $0 "$CiHubPreviousInstallDir\${CI_HUB_REPLACING_MARKER}" w
        ${IfNot} ${Errors}
          FileWrite $0 "${VERSION}"
          FileClose $0
        ${EndIf}
        !insertmacro CI_HUB_HOLD_CLEANUP_SCRIPTS "$CiHubPreviousInstallDir"
      ${EndIf}
    ${EndIf}
    Pop $0
  FunctionEnd

  Function .onGUIEnd
    ${If} $CiHubPreviousInstallDir != ""
      ; Only this run needed it. The uninstaller deletes it only when it gets to the end.
      Delete "$CiHubPreviousInstallDir\${CI_HUB_REPLACING_MARKER}"
      ; The template deletes uninstall.exe once the old uninstaller succeeds.
      ${If} ${FileExists} "$CiHubPreviousInstallDir\uninstall.exe"
      ${OrIf} ${FileExists} "$CiHubPreviousInstallDir\${MAINBINARYNAME}.exe"
        ; Still installed there: give its uninstaller its cleanup back.
        !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPTS "$CiHubPreviousInstallDir" 1
      ${Else}
        ; Uninstalled with nothing installed in its place. The held copy kept the template from
        ; removing the folder; it goes now if nothing else is in it.
        !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPTS "$CiHubPreviousInstallDir" 0
        RMDir "$CiHubPreviousInstallDir"
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend
