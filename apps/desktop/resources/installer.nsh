; Capture this file's directory at include time; inside a macro, ${__FILEDIR__}
; resolves to the caller's directory (app-builder-lib/templates/nsis/include).
!ifndef COBYTE_INSTALLER_RESOURCES_DIR
  !define COBYTE_INSTALLER_RESOURCES_DIR "${__FILEDIR__}"
!endif

; Declare a compile-time InstallDir without a trailing backslash so NSIS's native
; Browse dialog immediately appends \${APP_FILENAME} in the directory input box
; when the user picks a parent folder (e.g. E:\Program -> E:\Program\CoByte).
; Runtime .onInit (multiUser.nsh) still overrides $INSTDIR with registry/UserProgramFiles/D=.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    InstallDir "$LOCALAPPDATA\Programs\${APP_FILENAME}"
  !endif
!macroend

; Runs inside both the installer (before uninstallOldVersion) and the uninstaller
; (un.checkAppRunning when BUILD_UNINSTALLER is defined). Cleans processes locking
; $INSTDIR and any previously registered install directory, plus external provider
; daemons (such as agy.exe) currently parenting a target-dir acp-mcp-bridge process.
!macro customCheckAppRunning
  !define _COBYTE_CHK_ID ${__LINE__}
  Push $0
  InitPluginsDir
  File "/oname=$PLUGINSDIR\close-running-app.ps1" "${COBYTE_INSTALLER_RESOURCES_DIR}\close-running-app.ps1"
  cobyte_chk_retry_${_COBYTE_CHK_ID}:
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_INSTDIR", t "$INSTDIR")'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_APP_GUID", t "${APP_GUID}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_APP_ID", t "${APP_ID}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_UNINSTALL_KEY", t "${UNINSTALL_APP_KEY}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_UNINSTALL_EXE", t "${UNINSTALL_FILENAME}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_APP_EXE", t "${APP_EXECUTABLE_FILENAME}")'
  nsExec::Exec '"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\close-running-app.ps1"'
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_INSTDIR", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_APP_GUID", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_APP_ID", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_UNINSTALL_KEY", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_UNINSTALL_EXE", p 0)'
  System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_NSIS_APP_EXE", p 0)'
  ${If} $0 != "0"
    ${IfNot} ${Silent}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY cobyte_chk_retry_${_COBYTE_CHK_ID}
    ${EndIf}
    Pop $0
    Abort
  ${EndIf}
  Pop $0
  !undef _COBYTE_CHK_ID
!macroend

!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
!macroend
