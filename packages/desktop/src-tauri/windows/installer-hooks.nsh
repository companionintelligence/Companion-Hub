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
; `"<install folder>\uninstall.exe" _?=<install folder>`. `_?=` runs the uninstaller in place,
; from the install folder. Started any other way (Windows Settings, the Start menu, WinGet,
; Chocolatey) it first copies itself to %TEMP% and runs from there. So $EXEDIR equal to
; $INSTDIR means the app is being replaced, not removed. The hook treats that like update mode
; and skips the cleanup. It also clears the box's state, so the template keeps its own app-data
; folders too. 0.3.5's uninstaller, run that way by the 0.3.18 installer with the box ticked,
; deleted the Hub's data folder, its tunnel token and the desktop app's data.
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

!macro NSIS_HOOK_PREUNINSTALL
  Push $0
  Push $1
  StrCmp $UpdateMode "1" ci_hub_skip_cleanup 0
  ; In place: a newer installer is replacing this version (see above). Keep everything.
  StrCmp $EXEDIR $INSTDIR ci_hub_keep_everything 0
  StrCmp "$EXEDIR\" $INSTDIR ci_hub_keep_everything ci_hub_run_cleanup
  ci_hub_keep_everything:
    DetailPrint "Companion Hub: the installer is replacing this version, so the Hub's data, apps and Docker volumes stay"
    StrCpy $DeleteAppDataCheckboxState 0
    Goto ci_hub_skip_cleanup
  ci_hub_run_cleanup:
  ; A real uninstall. A newer installer that died after holding this version's script (see
  ; CiHubHoldPreviousCleanup below) left it as a .update-hold: put it back so the cleanup runs.
  !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPTS "$INSTDIR" 1
  ; Overwrites $0-$3 and $R0-$R3, so it comes before the script lookup below sets $0.
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  DetailPrint "Companion Hub: running uninstall cleanup..."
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
    ; -DeleteAppData only when "Delete the application data" is ticked (see above).
    StrCpy $1 ""
    StrCmp $DeleteAppDataCheckboxState "1" 0 +2
      StrCpy $1 " -DeleteAppData"
    ; Absolute path to system PowerShell ($SYSDIR resolves to System32, or SysWOW64 under
    ; WOW64 — both have powershell.exe) to avoid PATH/CWD hijacking during uninstall.
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$0"$1'
    Pop $1
  ci_hub_skip_cleanup:
  Pop $1
  Pop $0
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
; far has the script in resources\; the flat layout is held too, under its own name.
;
; When the window closes the held copy goes, unless the installed version is still there
; (Cancel, "Do not uninstall" with a different folder, or an install that stopped early): then
; it goes back. The install deletes a held copy in its own folder once its own files are in
; place. It can't do that any earlier: the template's running-app check comes right after
; NSIS_HOOK_PREINSTALL. Cancel there stops the install with the old version still in that
; folder. Nothing holding data moves, so an installer that dies in between loses nothing. An
; uninstaller from 0.3.20 or earlier just skips its cleanup. A later one puts the held copy
; back first.
;
; Not covered: the old template's own deletion of %APPDATA% and %LOCALAPPDATA%
; \computer.ci.app.hub (the desktop app's settings and WebView2 profile) when its box is
; ticked. A silent install (/S, the in-app update) never runs the old uninstaller.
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
  ; This version's files are here now: a held copy in this folder is out of date.
  !insertmacro CI_HUB_RELEASE_CLEANUP_SCRIPTS "$INSTDIR" 0
  ${If} $CiHubPreviousInstallDir == $INSTDIR
    StrCpy $CiHubPreviousInstallDir ""
  ${EndIf}
!macroend

; The template inserts this at the top level after its own defines and variables, so the
; functions can read ${MANUPRODUCTKEY} and ${MAINBINARYNAME}. A template without this hook
; fails the build: MUI's .onGUIInit calls a function that doesn't exist.
!macro NSIS_HOOK_PREFINISHPAGE
  ; MUI's .onGUIInit calls this before the first page. .onInit has set the registry context.
  Function CiHubHoldPreviousCleanup
    ; The folder the "Already Installed" page runs the old uninstaller in (`_?=`).
    ReadRegStr $CiHubPreviousInstallDir SHCTX "${MANUPRODUCTKEY}" ""
    ${If} $CiHubPreviousInstallDir != ""
      !insertmacro CI_HUB_HOLD_CLEANUP_SCRIPTS "$CiHubPreviousInstallDir"
    ${EndIf}
  FunctionEnd

  Function .onGUIEnd
    ${If} $CiHubPreviousInstallDir != ""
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
