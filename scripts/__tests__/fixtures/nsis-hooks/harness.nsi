; A cut-down Tauri NSIS installer and uninstaller around one installer-hooks file, for
; windows-installer-hooks.test.ts. makensis gets HOOK (the hooks file), VERSION (the version this
; build installs), OUT, ROOT (the scratch folder; events.log goes there) and MANUPRODUCTKEY (an
; HKCU key the test deletes, UNINSTKEY goes under it).
;
; Silent both ways. CheckIfAppIsRunning is a stub that only logs: nothing here looks for, starts
; or stops a process.
;
; Installer, /MODE= with /DIR=<installed version's folder>:
;   writeuninst       install this build's uninstaller as <dir>\uninstall.exe and record <dir>
;                     and VERSION in the registry, as an install does
;   upgrade           what the "Already Installed" page does on "Uninstall before installing", or
;                     on "Uninstall Companion Hub" for the same version: run <dir>\uninstall.exe in
;                     place with "Delete the application data" ticked (/DELETEAPPDATA stands in for
;                     the click, /UNTICKED leaves it out), install into <dir>, end. With /RETRY the
;                     first run is cancelled at the uninstaller's own running-app check. Next then
;                     runs it again.
;   uninstcancel      as upgrade, but Cancel on the page after: no install, end
;   cancel            end before the "Already Installed" page does anything
;   otherdir /NEW=n   install into n without uninstalling <dir>, end
;   appopen           install into <dir> without uninstalling it, but the running-app check
;                     that follows NSIS_HOOK_PREINSTALL is cancelled: no files written, end
;   crash             stop right after the window opens (exit code 2): no install, no end
;
; Uninstaller: /APPOPEN cancels the template's running-app check that follows the hook.
Unicode true
Name "Hook Harness"
OutFile "${OUT}"
RequestExecutionLevel user
SilentInstall silent
SilentUnInstall silent

!include LogicLib.nsh
!include FileFunc.nsh

!define MAINBINARYNAME "companion-hub"
!define PRODUCTNAME "Hook Harness"
!define UNINSTKEY "${MANUPRODUCTKEY}\Uninstall"

!macro CheckIfAppIsRunning EXE NAME
  !insertmacro LOG "check-running"
!macroend

!macro LOG TEXT
  FileOpen $R9 "${ROOT}\events.log" a
  FileSeek $R9 0 END
  FileWrite $R9 "${TEXT}$\r$\n"
  FileClose $R9
!macroend

; Where the template includes it: before its own defines and variables.
!include "${HOOK}"

Var UpdateMode
Var PassiveMode
Var DeleteAppDataCheckboxState

!ifmacrodef NSIS_HOOK_PREFINISHPAGE
  !insertmacro NSIS_HOOK_PREFINISHPAGE
!endif

; .onGUIInit, which MUI2 points at MUI_CUSTOMFUNCTION_GUIINIT. A silent installer has no window,
; so the section below calls these itself.
Function OnGUIInit
  !ifdef MUI_CUSTOMFUNCTION_GUIINIT
    Call ${MUI_CUSTOMFUNCTION_GUIINIT}
  !endif
FunctionEnd

Function OnGUIEnd
  !ifmacrodef NSIS_HOOK_PREFINISHPAGE
    Call .onGUIEnd
  !endif
FunctionEnd

; What Section Install writes to the registry for the next installer.
Function RecordInstall
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" "$INSTDIR"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
FunctionEnd

Section
  SetShellVarContext current
  ${GetOptions} $CMDLINE "/MODE=" $R0
  ${GetOptions} $CMDLINE "/DIR=" $R1
  ${GetOptions} $CMDLINE "/NEW=" $R2
  ${If} $R0 == "writeuninst"
    WriteUninstaller "$R1\uninstall.exe"
    StrCpy $INSTDIR $R1
    Call RecordInstall
    Return
  ${EndIf}

  Call OnGUIInit
  ${If} $R0 == "crash"
    Quit
  ${EndIf}

  ${If} $R0 == "upgrade"
  ${OrIf} $R0 == "uninstcancel"
    StrCpy $R4 "/DELETEAPPDATA "
    ${GetOptions} $CMDLINE "/UNTICKED" $R3
    ${IfNot} ${Errors}
      StrCpy $R4 ""
    ${EndIf}
    ${GetOptions} $CMDLINE "/RETRY" $R3
    ${IfNot} ${Errors}
      ExecWait '"$R1\uninstall.exe" $R4/APPOPEN _?=$R1' $R3
      !insertmacro LOG "old uninstaller exit $R3"
    ${EndIf}
    ExecWait '"$R1\uninstall.exe" $R4_?=$R1' $R3
    !insertmacro LOG "old uninstaller exit $R3"
    ; The template deletes the uninstaller it ran in place and then the folder, if that is empty.
    Delete "$R1\uninstall.exe"
    RMDir "$R1"
    StrCpy $INSTDIR $R1
  ${ElseIf} $R0 == "otherdir"
    StrCpy $INSTDIR $R2
  ${ElseIf} $R0 == "appopen"
    StrCpy $INSTDIR $R1
  ${EndIf}

  ${If} $R0 == "upgrade"
  ${OrIf} $R0 == "otherdir"
  ${OrIf} $R0 == "appopen"
    !ifmacrodef NSIS_HOOK_PREINSTALL
      !insertmacro NSIS_HOOK_PREINSTALL
    !endif
    ; The template's CheckIfAppIsRunning comes here. Cancel on its prompt aborts the section.
    ; The window then closes without anything installed.
    ${If} $R0 == "appopen"
      Call OnGUIEnd
      Return
    ${EndIf}
    CreateDirectory "$INSTDIR\resources"
    FileOpen $R9 "$INSTDIR\resources\uninstall-cleanup.ps1" w
    FileWrite $R9 "# new version$\r$\n"
    FileClose $R9
    FileOpen $R9 "$INSTDIR\${MAINBINARYNAME}.exe" w
    FileClose $R9
    WriteUninstaller "$INSTDIR\uninstall.exe"
    Call RecordInstall
    !ifmacrodef NSIS_HOOK_POSTINSTALL
      !insertmacro NSIS_HOOK_POSTINSTALL
    !endif
  ${EndIf}
  Call OnGUIEnd
SectionEnd

Function un.onInit
  SetShellVarContext current
  ${GetOptions} $CMDLINE "/UPDATE" $R0
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}
  ${GetOptions} $CMDLINE "/P" $R0
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}
  ${GetOptions} $CMDLINE "/DELETEAPPDATA" $R0
  ${IfNot} ${Errors}
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
FunctionEnd

; The template's Section Uninstall, cut down to the steps that matter here and in its order.
Section Uninstall
  !insertmacro NSIS_HOOK_PREUNINSTALL
  ; The template's CheckIfAppIsRunning. Cancel on its prompt aborts the uninstall here.
  ${GetOptions} $CMDLINE "/APPOPEN" $R0
  ${IfNot} ${Errors}
    !insertmacro LOG "uninstall cancelled at the running-app check"
    Abort
  ${EndIf}
  Delete "$INSTDIR\resources\uninstall-cleanup.ps1"
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR\resources"
  RMDir "$INSTDIR"
  DeleteRegKey SHCTX "${UNINSTKEY}"
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; The template deletes $APPDATA\<bundle id> and $LOCALAPPDATA\<bundle id> here.
    RMDir /r "${ROOT}\bundle-appdata"
  ${EndIf}
  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif
SectionEnd
