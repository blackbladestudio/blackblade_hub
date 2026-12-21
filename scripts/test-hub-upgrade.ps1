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
  if ($baseline -ne '0.0.1') { throw 'Expected a disposable 0.0.1 client' }
  if ($PublishedTag -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') { throw 'Expected a release tag' }
  $version = $PublishedTag.Substring(1)
}
if ($Mode -eq 'Upgrade') {
  # Pin the previous production installer before testing the upgrade helper.
  $baseline = '2.4.3'
  if ([version]$version -le [version]$baseline) { throw 'Expected a newer target version' }
  $initial = Join-Path $work 'baseline.exe'
  $url = "https://github.com/blackbladestudio/blackblade_hub/releases/download/v$baseline/BlackBlade.Hub.Setup.$baseline.exe"
  curl.exe --fail --silent --show-error --location --retry 3 --proto '=https' --output $initial $url
  if ($LASTEXITCODE -or (Get-FileHash $initial).Hash -ne '5f119fdc7d19f80915a8e74465bdc93df8d49418a57984c603cda198ebb651dd') {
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
  $manifest = curl.exe --fail --silent --show-error --location --retry 3 --proto '=https' "$releases/download/v$version/hub-update.json" | ConvertFrom-Json
  if ($LASTEXITCODE -or $manifest.version -ne $version -or $manifest.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid target manifest' }
  # Even a previously enabled autoInstall preference must not authorize installation.
  $profileDir = Join-Path $env:APPDATA 'BlackBlade Hub'
  New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
  Set-Content -Path (Join-Path $profileDir 'config.json') -Value '{"updates":{"autoCheck":true,"autoDownload":true,"autoInstall":true}}' -Encoding utf8NoBOM
  $client = Start-Process -FilePath $exe -ArgumentList '--hub-restore=tray' -WorkingDirectory $root -WindowStyle Hidden -PassThru
  $cache = Join-Path $env:APPDATA '*blade*\hub-updates'
  $timer = [Diagnostics.Stopwatch]::StartNew()
  $verifiedAt = $null
  while ($timer.Elapsed.TotalMinutes -lt 12) {
    Start-Sleep -Seconds 2
    if ($client.HasExited -or (Get-ItemProperty $key).DisplayVersion -ne $baseline) { throw 'Hub updated or exited without confirmation' }
    if ((Get-Process Studio-Hub-Setup -ErrorAction SilentlyContinue) -or (Test-Path "$cache\download-*\proceed") -or
        (Test-Path "$cache\download-*\previous") -or (Test-Path "$cache\download-*\ready.pid") -or
        (Test-Path "$cache\failed-update.txt")) { throw 'Installation was attempted without confirmation' }
    if ($null -eq $verifiedAt) {
      $file = Get-Item "$cache\download-*\Studio-Hub-Setup.exe" -ErrorAction SilentlyContinue |
        Where-Object Length -eq $manifest.size | Select-Object -First 1
      if (!$file) { continue }
      if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne $manifest.sha256) { throw 'Download digest mismatch' }
      $verifiedAt = $timer.Elapsed
      Write-Host "Background download of $version verified. Waiting past the old idle threshold."
    }
    if (($timer.Elapsed - $verifiedAt).TotalSeconds -ge 345) {
      if (!(Test-Path -LiteralPath $file.FullName) -or (Get-Content $marker -Raw) -ne 'preserve me') { throw 'Unexpected file changes' }
      Write-Host "Hub remained in the tray for 345 seconds after download. No installation, quit or restart."
      return
    }
  }
  throw 'Timed out waiting for a verified background download and idle observation'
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
