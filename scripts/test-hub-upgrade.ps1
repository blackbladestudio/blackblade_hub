# Run only on the disposable GitHub Windows runner, never on a developer installation.
param(
  [ValidateSet('Reinstall','Upgrade','Published')][string]$Mode = 'Reinstall',
  [string]$PublishedTag
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$env:RUNNER_TEMP) { throw 'Hosted CI only' }
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ae78da45-63c2-5b3f-88a9-367147351b1c'
if (Test-Path $key) { throw 'Unexpected pre-existing Hub installation' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$setup = "dist-package\BlackBlade Hub Setup $version.exe"
$root = Join-Path $env:RUNNER_TEMP 'Hub upgrade test'
$exe = Join-Path $root 'BlackBladeHub.exe'
$work = Join-Path $env:RUNNER_TEMP 'staged update'
New-Item -ItemType Directory -Path $work | Out-Null
$initial = $setup
$baseline = $version
if ($Mode -eq 'Published') {
  if ($PublishedTag -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') { throw 'Expected a release tag' }
  $version = $PublishedTag.Substring(1)
}
if ($Mode -ne 'Reinstall') {
  # Use the first released client with a working Windows update handoff.
  $baseline = '2.4.2'
  if ([version]$version -le [version]$baseline) { throw 'Expected a newer target version' }
  $initial = Join-Path $work 'baseline.exe'
  $url = "https://github.com/blackbladestudio/blackblade_hub/releases/download/v$baseline/BlackBlade.Hub.Setup.$baseline.exe"
  curl.exe --fail --silent --show-error --location --retry 3 --proto '=https' --output $initial $url
  if ($LASTEXITCODE -or (Get-FileHash $initial).Hash -ne '7b2b158786e8edacbc1320c245a469325039bb73a9557e0d2258624be48f02f3') {
    throw 'Cannot verify the baseline installer'
  }
}
$result = Start-Process -FilePath (Resolve-Path $initial).Path -ArgumentList @('/S','/currentuser',"/D=$root") -WindowStyle Hidden -PassThru -Wait
if ($result.ExitCode -or !(Test-Path $exe) -or (Get-ItemProperty $key).DisplayVersion -ne $baseline) {
  throw 'Initial silent install failed'
}
Write-Host "Installed Hub $baseline. Testing $Mode -> $version."
$marker = Join-Path $root 'ZionDCCTools\Maya\keep.txt'
New-Item -ItemType File -Path $marker -Value 'preserve me' -Force | Out-Null

function Assert-HubUpgrade {
  $entry = Get-ItemProperty $key
  if ($entry.DisplayVersion -ne $version -or $entry.DisplayIcon -ne "$exe,0" -or
      (Get-Item $exe).VersionInfo.ProductVersion -notin @($version, "$version.0") -or
      (Get-Content $marker -Raw) -ne 'preserve me') { throw 'Incorrect Hub version, install path or DCC files' }
  Write-Host "Silent update $baseline -> $version verified in a custom path, DCC files preserved."
}

if ($Mode -eq 'Published') {
  # Allow GitHub's latest redirect to switch before the client's first check.
  $releases = 'https://github.com/blackbladestudio/blackblade_hub/releases'
  for ($i = 0; $i -lt 18; $i++) {
    $target = curl.exe --silent --max-time 5 --output NUL --write-out '%{redirect_url}' "$releases/latest"
    if ($target -eq "$releases/tag/v$version") { break }
    Start-Sleep -Seconds 5
  }
  if ($target -ne "$releases/tag/v$version") { throw "GitHub latest does not point to $version" }
  # No staged file, injected clock or helper invocation. Let the released app do the entire update.
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $old = Start-Process -FilePath $exe -ArgumentList '--hub-restore=tray' -WorkingDirectory $root -WindowStyle Hidden -PassThru
  $cache = Join-Path $env:APPDATA '*blade*\hub-updates'
  $downloaded = $false
  while ($timer.Elapsed.TotalMinutes -lt 10) {
    Start-Sleep -Seconds 2
    if (Get-Process -Name BlackBladeHub,Studio-Hub-Setup -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0) {
      throw 'A visible Hub or installer window appeared during the background update'
    }
    if (!$downloaded -and (Test-Path "$cache\download-*\Studio-Hub-Setup.exe")) {
      $downloaded = $true
      Write-Host 'Background download detected. Waiting for the normal five-minute idle interval.'
    }
    if (Test-Path "$cache\failed-update.txt") { throw 'The automatic update rolled back' }
    if (!$old.HasExited) { continue }
    if ($timer.Elapsed.TotalMinutes -lt 5) { throw 'Hub exited before the idle interval elapsed' }
    if ((Get-ItemProperty $key -ErrorAction SilentlyContinue).DisplayVersion -ne $version) { continue }
    $new = Get-CimInstance Win32_Process -Filter "Name='BlackBladeHub.exe'" | Where-Object {
      $_.ExecutablePath -eq $exe -and $_.ProcessId -ne $old.Id -and $_.CommandLine -match '--hub-restore=tray' -and $_.CommandLine -notmatch '--type='
    } | Select-Object -First 1
    if (!$new) { continue }
    Start-Sleep -Seconds 5
    if (!$downloaded -or (Get-Process -Id $new.ProcessId).MainWindowHandle -ne 0) { throw 'Download or tray restart not verified' }
    Assert-HubUpgrade
    Write-Host "Automatic tray restart verified after $([int]$timer.Elapsed.TotalSeconds) seconds."
    return
  }
  $registeredVersion = (Get-ItemProperty $key -ErrorAction SilentlyContinue).DisplayVersion
  $authorized = Test-Path "$cache\download-*\proceed"
  throw "Update timed out (download: $downloaded, authorization: $authorized, old process exited: $($old.HasExited), installed: $registeredVersion)"
}

$installer = Join-Path $work 'Studio-Hub-Setup.exe'
Copy-Item -LiteralPath $setup -Destination $installer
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
  throw "Silent update helper failed ($($worker.ExitCode))"
}
if ((Get-Content $ready -Raw).Trim() -ne 'READY' -or (Get-Process BlackBladeHub -ErrorAction SilentlyContinue)) {
  throw 'Silent update failed to signal readiness or restarted Hub on exit'
}
Assert-HubUpgrade
