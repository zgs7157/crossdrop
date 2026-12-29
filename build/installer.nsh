; CrossDrop 安装程序的自定义 NSIS 行为
;
; 1) 安装与卸载均清理旧版本遗留的桌面 / 开始菜单快捷方式（本软件不创建快捷方式）
; 2) 卸载时结束残留进程、清空安装目录内用户后来放入的文件，并在卸载器退出后删除整个安装目录

!macro CD_DELETE_LEGACY_SHORTCUTS
  Delete "$DESKTOP\CrossDrop 跨网快传.lnk"
  Delete "$SMPROGRAMS\CrossDrop 跨网快传.lnk"
  Delete "$SMPROGRAMS\CrossDrop\CrossDrop 跨网快传.lnk"
  RMDir "$SMPROGRAMS\CrossDrop"
!macroend

!macro customInstall
  !insertmacro CD_DELETE_LEGACY_SHORTCUTS
!macroend

!macro customUnInstall
  !insertmacro CD_DELETE_LEGACY_SHORTCUTS

  SetOutPath "$TEMP"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\swiftshader"
  Delete "$INSTDIR\*.exe"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\*.ico"
  Delete "$INSTDIR\*.txt"
  RMDir "$INSTDIR"

  ; 卸载器自己仍在 $INSTDIR 中运行，交给临时批处理在退出后收尾
  InitPluginsDir
  FileOpen $0 "$TEMP\crossdrop-uninstall-cleanup.bat" w
  FileWrite $0 "timeout /t 3 /nobreak >nul$\r$\n"
  FileWrite $0 "rmdir /s /q $\"$INSTDIR$\"$\r$\n"
  FileWrite $0 "del /f /q $\"$TEMP\crossdrop-uninstall-cleanup.bat$\"$\r$\n"
  FileClose $0
  ExecShell "open" "$TEMP\crossdrop-uninstall-cleanup.bat" SW_HIDE
!macroend
