; SPDX-License-Identifier: AGPL-3.0-only

; The ARM64-only package lacks electron-builder's APP_64 define, so its
; x86 NSIS process otherwise defaults to the x86 Program Files folder.
!macro scapeNativeInstallDirectory
	!ifdef APP_ARM64
		${If} ${IsNativeARM64}
			ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
			!insertmacro GetDParameter $R0
			${If} $0 == ""
			${AndIf} $R0 == ""
				StrCpy $INSTDIR "$PROGRAMFILES64\${APP_FILENAME}"
			${EndIf}
		${EndIf}
	!endif
!macroend

; electron-builder calls this after its legacy EXE uninstall and before extraction.
!macro customUnInstallCheck
	IfErrors scapeReplaceMsi
	${If} $R0 != 0
		IfSilent +2
		MessageBox MB_OK|MB_ICONSTOP "$(uninstallFailed): $R0"
		SetErrorLevel 2
		Quit
	${EndIf}
scapeReplaceMsi:
	Call RemovePreviousMsi
!macroend

!macro scapeInstallerMigrationFunctions
Function RemovePreviousMsi
	; These are the permanent per-machine upgrade codes in electron-builder.config.cjs.
	!if "${APP_ID}" == "org.soundscaper.desktop"
		StrCpy $2 "{DC59358F-8C71-537E-9BDF-F565AC2BE491}"
	!else if "${APP_ID}" == "org.framescaper.desktop"
		StrCpy $2 "{1DCFD415-9A4D-5E4D-B5AA-9D9C66854660}"
	!else
		Return
	!endif
	SetRegView 64
	StrCpy $3 0
scapeFindMsi:
	System::Call '$SYSDIR\msi.dll::MsiEnumRelatedProductsW(w r2, i 0, i 0, w .r0) i.r1'
	${If} $1 == 259
		ReadRegDWORD $0 HKLM "Software\Mindscaper\${PRODUCT_NAME}\Installation" "ManagedByWindowsInstaller"
		${If} $0 != 1
			Return
		${EndIf}
	${ElseIf} $1 == 0
	${AndIf} $3 < 16
		IntOp $3 $3 + 1
		DetailPrint "Removing the previous Windows Installer installation of ${PRODUCT_NAME}."
		StrCpy $1 2
		ExecWait '"$SYSDIR\msiexec.exe" /x $0 /qn /norestart' $1
		${If} $1 == 0
			Goto scapeFindMsi
		${ElseIf} $1 == 3010
			IfSilent +2
			MessageBox MB_OK|MB_ICONINFORMATION "Restart Windows to finish removing ${PRODUCT_NAME}, then run this installer again."
			SetErrorLevel 3010
			Quit
		${EndIf}
	${EndIf}
	IfSilent +2
	MessageBox MB_OK|MB_ICONSTOP "The previous Windows Installer installation of ${PRODUCT_NAME} could not be removed (error $1)."
	SetErrorLevel 2
	Quit
FunctionEnd
!macroend
