!ifndef BUILD_UNINSTALLER
  # Skip the scope page. initMultiUser already accounts for /currentuser and /allusers.
  # Keep machine-only installs in place, otherwise prefer the current user's directory.
  !macro customInstallMode
    ${If} $hasPerMachineInstallation == "1"
    ${AndIf} $hasPerUserInstallation == "0"
      StrCpy $isForceMachineInstall "1"
    ${Else}
      StrCpy $isForceCurrentInstall "1"
    ${EndIf}
  !macroend
!endif

!include "getProcessInfo.nsh"
Var pid
!macro customCheckAppRunning
  ${If} ${Silent}
    # A user might reopen Hub between the helper's check and the installer starting.
    # Back out instead of invoking the default process termination loop.
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${If} $R0 == 0
      SetErrorLevel 32
      Quit
    ${EndIf}
  ${Else}
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${EndIf}
!macroend

# 只清理 Hub 自带的文件和两个运行时目录，保留同级的 DCC 工具及用户自选目录。
# 更新时沿用 electron-builder 的暂存和回滚逻辑，不移动工具文件。
!macro hubRemoveFile name
  ${If} ${FileExists} "$INSTDIR\${name}"
    ${If} ${isUpdated}
      ClearErrors
      Rename "$INSTDIR\${name}" "$PLUGINSDIR\old-install\${name}"
      IfErrors hubRestore
    ${Else}
      Delete "$INSTDIR\${name}"
    ${EndIf}
  ${EndIf}
!macroend

!macro hubStageDirectory name
  ${If} ${FileExists} "$INSTDIR\${name}\*.*"
    CreateDirectory "$PLUGINSDIR\old-install\${name}"
    Push "\${name}"
    Call un.atomicRMDir
    Pop $R0
    StrCmp $R0 "0" +2
    Goto hubRestore
  ${EndIf}
!macroend

!macro customRemoveFiles
  SetOutPath $TEMP
  ${If} ${isUpdated}
    CreateDirectory "$PLUGINSDIR\old-install"
    !insertmacro hubStageDirectory "locales"
    !insertmacro hubStageDirectory "resources"
  ${EndIf}

  !insertmacro hubRemoveFile "${APP_EXECUTABLE_FILENAME}"
  !insertmacro hubRemoveFile "chrome_100_percent.pak"
  !insertmacro hubRemoveFile "chrome_200_percent.pak"
  !insertmacro hubRemoveFile "d3dcompiler_47.dll"
  !insertmacro hubRemoveFile "ffmpeg.dll"
  !insertmacro hubRemoveFile "icudtl.dat"
  !insertmacro hubRemoveFile "libEGL.dll"
  !insertmacro hubRemoveFile "libGLESv2.dll"
  !insertmacro hubRemoveFile "LICENSE.electron.txt"
  !insertmacro hubRemoveFile "LICENSES.chromium.html"
  !insertmacro hubRemoveFile "resources.pak"
  !insertmacro hubRemoveFile "snapshot_blob.bin"
  !insertmacro hubRemoveFile "v8_context_snapshot.bin"
  !insertmacro hubRemoveFile "vk_swiftshader.dll"
  !insertmacro hubRemoveFile "vk_swiftshader_icd.json"
  !insertmacro hubRemoveFile "vulkan-1.dll"

  Delete "$INSTDIR\${UNINSTALL_FILENAME}"
  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\resources"
  RMDir "$INSTDIR"
  Goto hubDone

  hubRestore:
    Push ""
    Call un.restoreFiles
    Pop $R0
    Abort "Hub 文件正在使用中，请关闭 Hub 后重试。"
  hubDone:
    ClearErrors
!macroend
