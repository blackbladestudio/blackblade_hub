#requires -Version 7.2
# 在发布者的 Windows 账户下执行。仅签署已核对私有正式版来源的本地文件。
param([Parameter(Mandatory)][string]$ReleaseDir)

$ErrorActionPreference = 'Stop'
$dir = (Resolve-Path -LiteralPath $ReleaseDir).Path
$policy = Get-Content -LiteralPath "$PSScriptRoot/../src/main/services/dcc-maya.json" -Raw | ConvertFrom-Json
$payload = [IO.File]::ReadAllBytes((Join-Path $dir 'release.json'))
$release = [Text.Encoding]::UTF8.GetString($payload).TrimStart([char]0xfeff) | ConvertFrom-Json
if ($release.product -cne 'ZionDCCTools' -or $release.dcc -cne 'Maya' -or
    $release.version -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+$' -or $release.draft -or $release.prerelease -or
    $release.legacyVersion -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+$' -or $release.assets.Count -ne 2) {
    throw '需要包含 Maya 核心和 LegacyHH 的完整正式版清单'
}

foreach ($name in @("ZionDCCTools-Maya-$($release.version)-win64.zip", "ZionDCCTools-Maya-LegacyHH-$($release.legacyVersion)-win64.zip")) {
    $file = Get-Item -LiteralPath (Join-Path $dir $name)
    $assets = @($release.assets | Where-Object { $_.name -ceq $name })
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $checksum = (Get-Content -LiteralPath "$($file.FullName).sha256" -Raw).Trim()
    if ($assets.Count -ne 1 -or $assets[0].size -ne $file.Length -or
        $assets[0].sha256 -cne $hash -or $checksum -cne "$hash  $name") {
        throw "校验失败 $name"
    }
}
$scriptHash = Get-FileHash -LiteralPath (Join-Path $dir 'install_zion_dcc_tools.ps1') -Algorithm SHA256
if ($scriptHash.Hash -ne $policy.installerSha256) { throw '安装脚本未经审核' }
$original = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes((Join-Path $dir 'install_zion_dcc_tools.ps1')))
$utf8 = $original.Replace('/d /c `"', '/d /c `"chcp 65001 >nul & ')
$utf8Hash = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($utf8))
if ([Convert]::ToHexString($utf8Hash) -ne $policy.utf8InstallerSha256) { throw '安装脚本的 UTF-8 兼容副本未经审核' }

$key = [Security.Cryptography.CngKey]::Open('BlackBladeHub.ZionDCCTools.Maya.1')
$signer = [Security.Cryptography.ECDsaCng]::new($key)
try {
    if ([Convert]::ToBase64String($signer.ExportSubjectPublicKeyInfo()) -cne $policy.publicKey) {
        throw '当前签名密钥与 Hub 公钥不匹配'
    }
    $signature = $signer.SignData($payload, [Security.Cryptography.HashAlgorithmName]::SHA256)
    $catalog = @{
        payload = [Convert]::ToBase64String($payload)
        signature = [Convert]::ToBase64String($signature)
    } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText((Join-Path $dir 'latest.json'), $catalog)
    Write-Output "v$($release.version) 已签名。请先上传并回读校验版本目录，最后更新 $($policy.prefix)/latest.json。"
} finally {
    $signer.Dispose()
    $key.Dispose()
}
