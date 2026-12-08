; NSIS_HOOK_PREUNINSTALL as 0.3.5 and every release up to this fix shipped it, comments left out.
; Their uninstallers are on users' machines and run whenever a newer installer replaces them.

!macro NSIS_HOOK_PREUNINSTALL
  Push $0
  Push $1
  StrCmp $UpdateMode "1" ci_hub_skip_cleanup 0
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  DetailPrint "Companion Hub: running uninstall cleanup..."
  StrCpy $0 ""
  IfFileExists "$INSTDIR\uninstall-cleanup.ps1" 0 +2
    StrCpy $0 "$INSTDIR\uninstall-cleanup.ps1"
  IfFileExists "$INSTDIR\resources\uninstall-cleanup.ps1" 0 +2
    StrCpy $0 "$INSTDIR\resources\uninstall-cleanup.ps1"
  StrCmp $0 "" ci_hub_skip_cleanup 0
    StrCpy $1 ""
    StrCmp $DeleteAppDataCheckboxState "1" 0 +2
      StrCpy $1 " -DeleteAppData"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$0"$1'
    Pop $1
  ci_hub_skip_cleanup:
  Pop $1
  Pop $0
!macroend
