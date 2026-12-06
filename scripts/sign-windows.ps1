param(
    [Parameter(Mandatory = $true)][string[]]$Path,
    [string]$PfxPath = $env:WIN_SIGN_PFX_PATH,
    [string]$PfxPassword = $env:WIN_SIGN_PFX_PASSWORD,
    [string]$TimestampUrl = $env:WIN_SIGN_TIMESTAMP_URL
)

$ErrorActionPreference = "Stop"

function Get-SignToolPath {
    $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }

    $defaultRoots = @(
        "${env:ProgramFiles(x86)}\Windows Kits\10\bin",
        "${env:ProgramFiles}\Windows Kits\10\bin"
    )
    foreach ($root in $defaultRoots) {
        if (!(Test-Path $root)) { continue }
        $candidate = Get-ChildItem -Path $root -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($candidate) {
            return $candidate.FullName
        }
    }
    return $null
}

if ([string]::IsNullOrWhiteSpace($PfxPath)) {
    throw "PFX path is not set. Pass -PfxPath or WIN_SIGN_PFX_PATH."
}
if (!(Test-Path -LiteralPath $PfxPath -PathType Leaf)) {
    throw "PFX file not found: $PfxPath"
}
if ([string]::IsNullOrWhiteSpace($PfxPassword)) {
    throw "PFX password is empty. Pass -PfxPassword or WIN_SIGN_PFX_PASSWORD."
}
if ([string]::IsNullOrWhiteSpace($TimestampUrl)) {
    $TimestampUrl = "http://timestamp.digicert.com"
}

$signtool = Get-SignToolPath
if (-not $signtool) {
    throw "signtool.exe was not found. Install Windows SDK or Visual Studio Build Tools."
}

foreach ($file in (Resolve-Path -LiteralPath $Path)) {
    Write-Host "Signing: $($file.Path)"
    & $signtool sign `
        /fd SHA256 `
        /f $PfxPath `
        /p $PfxPassword `
        /tr $TimestampUrl `
        /td SHA256 `
        $file.Path
    if ($LASTEXITCODE -ne 0) {
        throw "signtool sign failed for $($file.Path)"
    }

    & $signtool verify /pa $file.Path
    if ($LASTEXITCODE -ne 0) {
        throw "signtool verify failed for $($file.Path)"
    }
}

Write-Host "Windows signing completed."
