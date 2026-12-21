# Run only on the disposable GitHub Windows runner, never on a developer installation.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) { throw 'Hosted CI only' }
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ae78da45-63c2-5b3f-88a9-367147351b1c'
if (Test-Path $key) { throw 'Unexpected pre-existing Hub installation' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$setup = (Resolve-Path "dist-package\BlackBlade Hub Setup $version.exe").Path
$root = Join-Path $env:RUNNER_TEMP 'Hub upgrade test'
$exe = Join-Path $root 'BlackBladeHub.exe'
$work = Join-Path $env:RUNNER_TEMP 'staged update'
New-Item -ItemType Directory -Path $work | Out-Null
$installer = Join-Path $work 'Studio-Hub-Setup.exe'
Copy-Item -LiteralPath $setup -Destination $installer
$result = Start-Process -FilePath $setup -ArgumentList @('/S','/currentuser',"/D=$root") -WindowStyle Hidden -PassThru -Wait
if ($result.ExitCode -or !(Test-Path $exe)) { throw 'Initial silent install failed' }
$marker = Join-Path $root 'ZionDCCTools\Maya\keep.txt'
New-Item -ItemType File -Path $marker -Value 'preserve me' -Force | Out-Null
$hash = (Get-FileHash $installer).Hash
$ready = Join-Path $work 'ready.txt'
$parent = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile -Command "Start-Sleep -Seconds 8"' -WindowStyle Hidden -PassThru
$helper = Join-Path $root 'resources\tools\apply-hub-update.ps1'
$arguments = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"{0}"' -f $helper),
  '-ParentId',$parent.Id,'-Exe',('"{0}"' -f $exe),'-Installer',('"{0}"' -f $installer),
  '-Version',$version,'-Digest',$hash,'-Restore','exit')
$errLog = Join-Path $work 'error.txt'
$worker = Start-Process -FilePath powershell.exe -ArgumentList $arguments -WorkingDirectory $work -WindowStyle Hidden -PassThru -RedirectStandardOutput $ready -RedirectStandardError $errLog
[IO.File]::WriteAllText((Join-Path $work 'proceed'),[string]$worker.Id)
if (!$worker.WaitForExit(150000) -or $worker.ExitCode -ne 0) {
  Get-Content $ready, $errLog
  Get-ItemProperty $key | Select-Object DisplayIcon,DisplayVersion,UninstallString | Format-List
  throw "Silent reinstall helper failed ($($worker.ExitCode))"
}
if ((Get-Content $ready -Raw).Trim() -ne 'READY' -or (Get-Content $marker -Raw) -ne 'preserve me' -or
    (Get-ItemProperty $key).DisplayVersion -ne $version -or (Get-Process BlackBladeHub -ErrorAction SilentlyContinue)) {
  throw 'Silent update changed user data or restarted Hub on exit'
}
Write-Host "Silent update verified in a custom path, DCC files preserved."
