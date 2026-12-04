; AIA II NSIS customizations (included via nsis.include in electron-builder.yml).
;
; electron-builder's installer copies itself to %LOCALAPPDATA%\<name>-updater\installer.exe
; for electron-updater's differential updates. AIA II has no auto-updater, so that copy is
; just ~100 MB of leftovers that the uninstaller would never remove. Drop it after install,
; and clean it up on uninstall too (in case an older installer left one behind).
; The user's data in %APPDATA%\AIA II is NOT touched here (see deleteAppDataOnUninstall).

!macro aiaRemoveStoredInstaller
  !ifdef APP_INSTALLER_STORE_FILE
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endif}
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    ; only removes the folder if it is empty
    RMDir "$LOCALAPPDATA\${APP_PACKAGE_NAME}-updater"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
  !endif
!macroend

!macro customInstall
  !insertmacro aiaRemoveStoredInstaller
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    !insertmacro aiaRemoveStoredInstaller
  ${endif}
!macroend
