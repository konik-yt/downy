!ifndef DOWNY_INSTALLER_NSH
!define DOWNY_INSTALLER_NSH

!include "LogicLib.nsh"
!include "WinMessages.nsh"

; Sets $5 to "1" when the user has a Path value that ReadRegStr could not read. Uses $2 and $4.
!macro FindUserPath
  StrCpy $4 0
  StrCpy $5 "0"
  ${Do}
    ClearErrors
    EnumRegValue $2 HKCU "Environment" $4
    ${If} ${Errors}
      ${Break}
    ${EndIf}
    ${If} $2 == ""
      ${Break}
    ${EndIf}
    ${If} $2 == "Path"
      StrCpy $5 "1"
      ${Break}
    ${EndIf}
    IntOp $4 $4 + 1
  ${Loop}
!macroend

; Moves the first entry of the ";" list in $3 to $2. Uses $4 and $6.
!macro NextPathEntry
  StrCpy $4 0
  ${Do}
    StrCpy $6 $3 1 $4
    ${If} $6 == ""
      StrCpy $2 $3
      StrCpy $3 ""
      ${Break}
    ${EndIf}
    ${If} $6 == ";"
      ${If} $4 == 0
        StrCpy $2 ""
      ${Else}
        StrCpy $2 $3 $4
      ${EndIf}
      IntOp $4 $4 + 1
      StrCpy $3 $3 "" $4
      ${Break}
    ${EndIf}
    IntOp $4 $4 + 1
  ${Loop}
!macroend

; Drops trailing backslashes from $R0. Uses $6.
!macro TrimBackslashes
  ${DoWhile} $R0 != ""
    StrCpy $6 $R0 1 -1
    ${If} $6 != "\"
      ${Break}
    ${EndIf}
    StrCpy $R0 $R0 -1
  ${Loop}
!macroend

!macro customInstall
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $R0

  StrCpy $1 "$INSTDIR\resources\bin"

  ClearErrors
  ReadRegStr $0 HKCU "Environment" "Path"
  ${If} ${Errors}
    !insertmacro FindUserPath

    ${If} $5 == "1"
      DetailPrint "User PATH could not be read safely (too long). See docs/agents.md to add $1 to PATH manually."
    ${Else}
      WriteRegExpandStr HKCU "Environment" "Path" "$1"
      SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
    ${EndIf}
  ${ElseIf} $0 == ""
    WriteRegExpandStr HKCU "Environment" "Path" "$1"
    SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
  ${Else}
    StrCpy $3 $0
    StrCpy $5 "0"

    ${DoWhile} $3 != ""
      !insertmacro NextPathEntry

      StrCpy $R0 $2
      !insertmacro TrimBackslashes

      ${If} $R0 == $1
        StrCpy $5 "1"
        ${Break}
      ${EndIf}
    ${Loop}

    ${If} $5 == "0"
      StrLen $2 $0
      StrLen $3 $1
      IntOp $4 $2 + $3
      StrCpy $6 $0 1 -1
      ${If} $6 != ";"
        IntOp $4 $4 + 1
      ${EndIf}
      ${If} $4 >= ${NSIS_MAX_STRLEN}
        DetailPrint "User PATH is too long to append $1 safely. See docs/agents.md to add it manually."
      ${Else}
        ${If} $6 == ";"
          StrCpy $0 "$0$1"
        ${Else}
          StrCpy $0 "$0;$1"
        ${EndIf}
        WriteRegExpandStr HKCU "Environment" "Path" "$0"
        SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
      ${EndIf}
    ${EndIf}
  ${EndIf}

  Pop $R0
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro customUnInstall
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $R0
  Push $R1

  StrCpy $1 "$INSTDIR\resources\bin"

  ClearErrors
  ReadRegStr $0 HKCU "Environment" "Path"
  ${If} ${Errors}
    !insertmacro FindUserPath

    ${If} $5 == "1"
      DetailPrint "User PATH could not be read safely (too long). See docs/agents.md to remove $1 from PATH manually."
    ${EndIf}
  ${Else}
    StrCpy $3 $0
    StrCpy $5 "0"
    StrCpy $R1 ""

    ${DoWhile} $3 != ""
      !insertmacro NextPathEntry

      ${If} $2 == ""
        ${Continue}
      ${EndIf}

      StrCpy $R0 $2
      !insertmacro TrimBackslashes

      ${If} $R0 == $1
        StrCpy $5 "1"
      ${ElseIf} $R1 == ""
        StrCpy $R1 $2
      ${Else}
        StrCpy $R1 "$R1;$2"
      ${EndIf}
    ${Loop}

    ${If} $5 == "1"
      ${If} $R1 == ""
        DeleteRegValue HKCU "Environment" "Path"
      ${Else}
        WriteRegExpandStr HKCU "Environment" "Path" "$R1"
      ${EndIf}
      SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
    ${EndIf}
  ${EndIf}

  Pop $R1
  Pop $R0
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!endif
