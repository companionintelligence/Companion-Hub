; A cut-down Tauri NSIS installer and uninstaller around one installer-hooks file, for
; windows-installer-hooks.test.ts. makensis gets HOOK (the hooks file), OUT, ROOT (the scratch
; folder; events.log goes there) and MANUPRODUCTKEY (an HKCU key the test deletes).
;
; Silent both ways. CheckIfAppIsRunning is a stub that only logs: nothing here looks for, starts
; or stops a process.
;
; Installer, /MODE= with /DIR=<installed version's folder>:
;   writeuninst       write this hook's uninstaller to <dir>\uninstall.exe
;   upgrade           what the "Already Installed" page does on "Uninstall before installing":
;                     run <dir>\uninstall.exe in place with "Delete the application data"
;                     ticked (/DELETEAPPDATA stands in for the click), install into <dir>, end
;   cancel            end before the "Already Installed" page does anything
;   otherdir /NEW=n   install into n without uninstalling <dir>, end
;   appopen           install into <dir> without uninstalling it, but the running-app check
;                     that follows NSIS_HOOK_PREINSTALL is cancelled: no files written, end
;   crash             stop right after the window opens (exit code 2): no install, no end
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

Section
  SetShellVarContext current
  ${GetOptions} $CMDLINE "/MODE=" $R0
  ${GetOptions} $CMDLINE "/DIR=" $R1
  ${GetOptions} $CMDLINE "/NEW=" $R2
  ${If} $R0 == "writeuninst"
    WriteUninstaller "$R1\uninstall.exe"
    Return
  ${EndIf}

  ; The installed version's folder, as its installer recorded it.
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" "$R1"
  Call OnGUIInit
  ${If} $R0 == "crash"
    Quit
  ${EndIf}

  ${If} $R0 == "upgrade"
    ExecWait '"$R1\uninstall.exe" /DELETEAPPDATA _?=$R1' $R3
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
  ${GetOptions} $CMDLINE "/DELETEAPPDATA" $R0
  ${IfNot} ${Errors}
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
FunctionEnd

; The template's Section Uninstall, cut down to the steps that matter here and in its order.
Section Uninstall
  !insertmacro NSIS_HOOK_PREUNINSTALL
  Delete "$INSTDIR\resources\uninstall-cleanup.ps1"
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"
  RMDir "$INSTDIR\resources"
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; The template deletes $APPDATA\<bundle id> and $LOCALAPPDATA\<bundle id> here.
    RMDir /r "${ROOT}\bundle-appdata"
  ${EndIf}
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
