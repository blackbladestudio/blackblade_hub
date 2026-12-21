# Runs from Hub's installed tools directory. The caller pins the hash from a verified manifest.
param(
  [Parameter(Mandatory)][int]$ParentId,
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$Digest,
  [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
  [Parameter(Mandatory)][ValidateSet('normal','maximized','minimized','tray','exit')][string]$Restore
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -LiteralPath $Exe
$work = Split-Path -LiteralPath $Installer
$approval = Join-Path $work 'proceed'
$backup = Join-Path $work 'previous'
$failure = Join-Path (Split-Path -LiteralPath $work) 'failed-update.txt'
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ae78da45-63c2-5b3f-88a9-367147351b1c'
$started = $false
$restart = $false
$code = 1
function Copy-HubFiles([string]$Source, [string]$Destination) {
  # Only the files owned by the Hub installer. Never copy/remove sibling DCC directories.
  $files = @('BlackBladeHub.exe','Uninstall BlackBladeHub.exe','chrome_100_percent.pak','chrome_200_percent.pak',
    'd3dcompiler_47.dll','ffmpeg.dll','icudtl.dat','libEGL.dll','libGLESv2.dll','LICENSE.electron.txt',
    'LICENSES.chromium.html','resources.pak','snapshot_blob.bin','v8_context_snapshot.bin',
    'vk_swiftshader.dll','vk_swiftshader_icd.json','vulkan-1.dll','resources','locales')
  [IO.Directory]::CreateDirectory($Destination) | Out-Null
  foreach ($name in $files) {
    $path = Join-Path $Source $name
    if (!(Test-Path -LiteralPath $path)) { continue }
    if ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
    Copy-Item -LiteralPath $path -Destination $Destination -Recurse -Force
  }
}
try {
  $parent = Get-Process -Id $ParentId
  $null = $parent.Handle
  $registered = Get-ItemProperty -LiteralPath $uninstall
  if ($registered.DisplayIcon -ne "$Exe,0" -or $registered.UninstallString -notmatch '/currentuser' -or
      [IO.Path]::GetFileName($Exe) -ne 'BlackBladeHub.exe') { throw 'Not a current-user installation' }
  if (Test-Path -LiteralPath $backup) { throw 'Stale backup directory' }
  $lock = [IO.File]::Open($Installer, 'Open', 'Read', 'Read')
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($sha.ComputeHash($lock)).Replace('-', '') }
  finally { $sha.Dispose() }
  if ($actual -ne $Digest) { throw 'Installer hash mismatch' }
  Copy-HubFiles $root $backup
  [IO.File]::WriteAllText((Join-Path $work 'ready.tmp'), [string]$PID)
  [IO.File]::Move((Join-Path $work 'ready.tmp'), (Join-Path $work 'ready.pid'))
  [Console]::WriteLine('READY')
  for ($i = 0; $i -lt 100 -and !(Test-Path -LiteralPath $approval); $i++) { Start-Sleep -Milliseconds 100 }
  if ([IO.File]::ReadAllText($approval) -ne [string]$PID -or !$parent.WaitForExit(30000)) { throw 'Not authorized' }
  if ((Get-Process -Name BlackBladeHub -ErrorAction SilentlyContinue)) { throw 'Hub reopened' }
  $restart = $Restore -ne 'exit'
  $started = $true
  $result = Start-Process -FilePath $Installer -ArgumentList @('/S','--updated','/currentuser',"/D=$root") -WindowStyle Hidden -Wait -PassThru
  if ($result.ExitCode -ne 0 -or !(Test-Path -LiteralPath $Exe) -or
      (Get-Item -LiteralPath $Exe).VersionInfo.ProductVersion -notin @($Version, "$Version.0") -or
      !(Test-Path -LiteralPath (Join-Path $root 'resources\app.asar'))) { throw 'Installation failed' }
  $code = 0
} catch {
  [Console]::Error.WriteLine("Hub update failed at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)")
  if ($started) {
    [IO.File]::WriteAllText($failure,$Digest)
    if (!(Get-Process -Name BlackBladeHub -ErrorAction SilentlyContinue)) {
      $restart = $false
      Copy-HubFiles $backup $root
      New-Item -Path $uninstall -Force | Out-Null
      foreach ($prop in $registered.PSObject.Properties) {
        if ($prop.Name -notmatch '^PS' -and $null -ne $prop.Value) {
          Set-ItemProperty -LiteralPath $uninstall -Name $prop.Name -Value $prop.Value
        }
      }
      $restart = $Restore -ne 'exit'
    } else { $restart = $false }
  }
} finally {
  if ($lock) { $lock.Dispose() }
}
if ($restart) {
  $style = if ($Restore -eq 'tray') { 'Hidden' } elseif ($Restore -eq 'minimized') { 'Minimized' } else { 'Normal' }
  Start-Process -FilePath $Exe -ArgumentList "--hub-restore=$Restore" -WorkingDirectory $root -WindowStyle $style
}
exit $code
