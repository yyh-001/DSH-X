; 修复 electron-updater 传 /D=<当前目录> 且路径含空格时，
; Node child_process.spawn 在 Windows 上自动给参数加双引号导致
; electron-builder 内置 GetDParameter 截出的 $INSTDIR 末尾残留双引号的问题。
!macro customInit
  StrCpy $0 $INSTDIR 1 -1
  ${If} $0 == '"'
    StrCpy $INSTDIR $INSTDIR -1
  ${EndIf}
!macroend
