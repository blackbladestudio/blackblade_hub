# Start the worker in a separate hidden Windows console so it can outlive Electron.
param(
  [Parameter(Mandatory)][int]$ParentId,
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$Digest,
  [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
  [Parameter(Mandatory)][ValidateSet('normal','maximized','minimized','tray','exit')][string]$Restore
)
$ErrorActionPreference = 'Stop'
$work = Split-Path -LiteralPath $Installer
$ready = Join-Path $work 'ready.pid'
if (Test-Path -LiteralPath $ready) { throw 'Stale update' }
$helper = Join-Path $PSScriptRoot 'apply-hub-update.ps1'
$arguments = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"{0}"' -f $helper),
  '-ParentId',$ParentId,'-Exe',('"{0}"' -f $Exe),'-Installer',('"{0}"' -f $Installer),
  '-Version',$Version,'-Digest',$Digest,'-Restore',$Restore)
$worker = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WorkingDirectory $work -WindowStyle Hidden -PassThru
for ($i = 0; $i -lt 400; $i++) {
  if ($worker.HasExited) { throw 'Update worker exited before authorization' }
  if (Test-Path -LiteralPath $ready) {
    if ([IO.File]::ReadAllText($ready) -ne [string]$worker.Id) { throw 'Unexpected update worker' }
    [Console]::WriteLine("READY $($worker.Id)")
    exit 0
  }
  Start-Sleep -Milliseconds 100
}
throw 'Timed out preparing Hub update'
