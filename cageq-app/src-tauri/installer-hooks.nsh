; Hooks Tauri's NSIS template runs (tauri.conf.json, bundle.windows.nsis.installerHooks).
;
; The app is installed per user and never elevated, but its audio engine is machine-wide:
; registered with Windows, attached to devices, a DLL in Program Files. Uninstalling the app has
; to take that with it, through the engine's own setup helper and one administrator prompt.

; Is this the user removing CAGEq, rather than an update replacing it? A newer installer runs the
; old version's uninstaller first (its preselected choice) without telling it why, and the engine
; must survive that. What differs is where the uninstaller runs from: started by the user or by
; Windows it moves itself to a temp folder first, an installer runs it in place.
!macro CAGEQ_IF_REAL_UNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $EXEDIR != $INSTDIR
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CAGEQ_IF_REAL_UNINSTALL
  ${AndIf} ${FileExists} "$INSTDIR\apo\cageq-apo-setup.exe"
    ; Before anything is removed: the user may still cancel here, and a running app would write
    ; its correction again.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

    ; What is left, without elevation. $0: exit code, 10 = something. $1: what, as text.
    nsExec::ExecToStack '"$INSTDIR\apo\cageq-apo-setup.exe" leftovers'
    Pop $0
    Pop $1
    StrCmp $0 "10" 0 cageq_engine_done
    cageq_engine_remove:
      DetailPrint "Removing CAGEq's audio engine (needs administrator rights)..."
      ClearErrors
      ExecShellWait "runas" "$INSTDIR\apo\cageq-apo-setup.exe" "reset" SW_HIDE

      ; Judged by the result: a declined prompt and a failed removal both leave something.
      nsExec::ExecToStack '"$INSTDIR\apo\cageq-apo-setup.exe" leftovers'
      Pop $0
      Pop $1
      StrCmp $0 "10" 0 cageq_engine_done
      ${If} $PassiveMode = 1
        Goto cageq_engine_done
      ${EndIf}
      MessageBox MB_ABORTRETRYIGNORE|MB_ICONEXCLAMATION "CAGEq's audio engine was not removed completely. That needs administrator rights.$\n$\n$1$\nRetry: try again.$\nIgnore: uninstall CAGEq anyway and leave this behind.$\nAbort: keep CAGEq installed." /SD IDIGNORE IDRETRY cageq_engine_remove IDIGNORE cageq_engine_done
      Abort "Cancelled. CAGEq is still installed."
    cageq_engine_done:
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro CAGEQ_IF_REAL_UNINSTALL
    ; Corrections of an engine that was detached earlier, or that stays behind: without them it
    ; does nothing. Usually gone by now.
    ReadEnvStr $0 "ProgramData"
    ${If} $0 != ""
      Delete "$0\${PRODUCTNAME}\apo\{*}.cfg"
      RMDir "$0\${PRODUCTNAME}\apo"
      RMDir "$0\${PRODUCTNAME}"
    ${EndIf}
    ; Downloaded headphone data. It sits in the default install folder, which stayed for it.
    RMDir /r "$LOCALAPPDATA\${PRODUCTNAME}\cache"
    RMDir "$LOCALAPPDATA\${PRODUCTNAME}"
  ${EndIf}
!macroend
