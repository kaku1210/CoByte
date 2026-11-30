!include "StrFunc.nsh"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define CoByteStrRep '${UnStrRep}'
!else
  ${StrRep}
  !define CoByteStrRep '${StrRep}'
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

!macro customAppRunningMessages
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:COBYTE_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'ByteDock', 'T3 Code (Alpha)', 'T3 Code (Beta)', 'T3 Code (Nightly)' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "COBYTE_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "ByteDock"
      ${OrIf} $1 == "T3 Code (Alpha)"
      ${OrIf} $1 == "T3 Code (Beta)"
      ${OrIf} $1 == "T3 Code (Nightly)"
        ${CoByteStrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${CoByteStrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${CoByteStrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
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
