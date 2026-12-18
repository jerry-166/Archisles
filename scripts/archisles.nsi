Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
Name "Archisles"
OutFile "${OUTPUT}"
SetCompressor zlib
!ifdef CHECK
  SetCompress off
!endif
!define MUI_WELCOMEFINISHPAGE_BITMAP "${WIZARD}"
BrandingText "Archisles · 个人行动工作台"
VIProductVersion "${NUMERIC}"
VIAddVersionKey "ProductName" "Archisles"
VIAddVersionKey "CompanyName" "Archisles"
VIAddVersionKey "FileDescription" "Archisles 安装程序"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Archisles"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!ifdef CHECK
  !define HOME "${CHECK}\app"
  !define MENU "${CHECK}\menu.lnk"
  !define LINK "${CHECK}\desktop.lnk"
  !define KEY "Software\ArchislesInstallerCheck${CHECKID}"
!else
  !define HOME "$LOCALAPPDATA\Programs\Archisles"
  !define MENU "$SMPROGRAMS\Archisles.lnk"
  !define LINK "$DESKTOP\Archisles.lnk"
  !define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Archisles"
!endif
!define MUI_WELCOMEPAGE_TITLE "安装 Archisles"
!define MUI_WELCOMEPAGE_TEXT "一个人，也可以拥有许多世界。$\r$\n$\r$\n本程序只为当前用户安装。升级前请先退出工作台并备份数据。$\r$\n$\r$\n安装位置$\r$\n$INSTDIR"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\ActionWorkbench.exe"
!define MUI_FINISHPAGE_RUN_TEXT "启动 Archisles"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除 Archisles 和它的快捷方式。工作台数据库、邮箱配置、插件数据和个人备份将保留。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
    Abort "需要 64 位 Windows。"
  ${EndIf}
  StrCpy $INSTDIR "${HOME}"
  IfFileExists "$INSTDIR\*.*" 0 ready
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" 0 conflict
  IfFileExists "$INSTDIR\ActionWorkbench.exe" 0 ready
  ClearErrors
  FileOpen $0 "$INSTDIR\ActionWorkbench.exe" a
  IfErrors busy
  FileClose $0
  Goto ready
  busy:
    MessageBox MB_OK|MB_ICONSTOP "请先退出 Archisles，再重新安装。" /SD IDOK
    Abort
  conflict:
    MessageBox MB_OK|MB_ICONSTOP "目标目录已有其他文件，请先检查后重试。" /SD IDOK
    Abort
  ready:
FunctionEnd

Section "Archisles 个人行动工作台" main
  SectionIn RO
  SetOutPath "$INSTDIR"
  File /r "${SOURCE}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${KEY}" "DisplayName" "Archisles"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "Publisher" "Archisles"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" '"$INSTDIR\ActionWorkbench.exe",0'
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  IfFileExists "${MENU}" +3
  CreateShortCut "${MENU}" "$INSTDIR\ActionWorkbench.exe" "" "$INSTDIR\ActionWorkbench.exe" 0
  WriteRegDWORD HKCU "${KEY}" "MenuShortcut" 1
SectionEnd

Section "创建桌面快捷方式" desktop
  IfFileExists "${LINK}" +3
  CreateShortCut "${LINK}" "$INSTDIR\ActionWorkbench.exe" "" "$INSTDIR\ActionWorkbench.exe" 0
  WriteRegDWORD HKCU "${KEY}" "DesktopShortcut" 1
SectionEnd

Section "Uninstall"
  StrCmp "$INSTDIR" "${HOME}" 0 invalid
  ReadRegStr $0 HKCU "${KEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" 0 invalid
  ClearErrors
  Delete "$INSTDIR\ActionWorkbench.exe"
  IfErrors busy
  !include "${DELETE_LIST}"
  ReadRegDWORD $0 HKCU "${KEY}" "DesktopShortcut"
  StrCmp $0 1 0 +2
  Delete "${LINK}"
  ReadRegDWORD $0 HKCU "${KEY}" "MenuShortcut"
  StrCmp $0 1 0 +2
  Delete "${MENU}"
  DeleteRegKey HKCU "${KEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Goto done
  busy:
    MessageBox MB_OK|MB_ICONSTOP "请先退出 Archisles，再重新卸载。" /SD IDOK
  invalid:
    Abort
  done:
SectionEnd
