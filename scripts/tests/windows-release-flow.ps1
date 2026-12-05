# Run in a fresh pwsh process after building the six release binaries and installing WiX 5.
$ErrorActionPreference = "Stop"
$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$testDir = (New-Item -ItemType Directory -Path (Join-Path $repoRoot "target\$([IO.Path]::GetRandomFileName())")).FullName
$package = Join-Path $repoRoot "scripts\package-windows.ps1"
$asset = "adobe-mcp-rs-windows-x86_64"
$executables = @("adobe-mcp-app.exe", "ae-mcp.exe", "ai-mcp.exe", "id-mcp.exe", "pr-mcp.exe", "ps-mcp.exe")
$verified = [Collections.Generic.List[string]]::new()
$signToolCalls = [Collections.Generic.List[string]]::new()
$unsignedExe = $null
$rejectMsi = $false
$promotion = @{ Blocker = $null; Lock = $null }

# Model signing as a byte change; WiX, ZIP creation and extraction are real.
function Get-Command {
    [CmdletBinding()]
    param([string]$Name)

    if ($Name -eq "signtool.exe") {
        return @{ Source = {
            $path = $args[-1]
            $name = Split-Path -Leaf $path
            $signToolCalls.Add("$($args[0]) $name")
            if ($args[0] -eq "sign" -and $name -ne $unsignedExe) {
                [IO.File]::AppendAllText($path, "test signature")
            }
            $global:LASTEXITCODE = 0
            if ($rejectMsi -and $args[0] -eq "verify" -and $name -eq "$asset.msi") {
                $global:LASTEXITCODE = 1
            }
        } }
    }
    Microsoft.PowerShell.Core\Get-Command @PSBoundParameters
}

function Get-AuthenticodeSignature {
    param([string]$LiteralPath)

    if ((Split-Path -Leaf (Split-Path -Parent $LiteralPath)) -ne "extracted") {
        throw "Expected signature verification on an extracted executable: $LiteralPath"
    }
    $name = Split-Path -Leaf $LiteralPath
    $verified.Add($name)
    if ($promotion.Blocker -and -not $promotion.Lock) {
        Set-Content -LiteralPath $promotion.Blocker -Value "existing checksum"
        $promotion.Lock = [IO.File]::Open($promotion.Blocker, "Open", "Read", "Read")
    }
    if ($name -eq $unsignedExe) {
        return Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $LiteralPath
    }
    $original = Get-Item -LiteralPath (Join-Path $repoRoot "target\release\$name")
    $archiveCopy = Get-Item -LiteralPath $LiteralPath
    return @{ Status = if ($archiveCopy.Length -eq ($original.Length + "test signature".Length)) { "Valid" } else { "NotSigned" } }
}

function Assert-SignedPackageFails {
    param([string]$Directory, [string]$Message)

    try {
        & $package -OutputDir $Directory -RequireMsi -SkipBuild -Sign
    }
    catch {
        if ($_.Exception.Message -notlike $Message) { throw }
        return
    }
    throw "Expected packaging to fail: $Message"
}

function Assert-PackageChecksums {
    param([string]$Directory)

    $checksums = Get-FileHash -Algorithm SHA256 -LiteralPath "$Directory\$asset.msi", "$Directory\$asset.zip" |
        ForEach-Object { "$($_.Hash.ToLower())  $(Split-Path -Leaf $_.Path)" }
    if (Compare-Object $checksums (Get-Content -LiteralPath "$Directory\SHA256SUMS.txt")) {
        throw "Checksums do not match final artifacts in $Directory."
    }
}

try {
    $env:WIN_SIGN_PFX_PATH = Join-Path $testDir "unused.pfx"
    $env:WIN_SIGN_PFX_PASSWORD = "test-only"
    $env:WIN_SIGN_TIMESTAMP_URL = "https://example.invalid"
    Set-Content -LiteralPath $env:WIN_SIGN_PFX_PATH -Value "unused"

    $signed = Join-Path $testDir "signed"
    & $package -OutputDir $signed -RequireMsi -SkipBuild -Sign
    if (Compare-Object $executables $verified) {
        throw "Did not verify all six extracted executables."
    }
    foreach ($name in ($executables + "$asset.msi")) {
        if ($signToolCalls -notcontains "sign $name" -or $signToolCalls -notcontains "verify $name") {
            throw "Missing SignTool sign/verify calls for $name."
        }
    }
    Assert-PackageChecksums $signed

    $wix = Join-Path $env:USERPROFILE ".dotnet\tools\wix.exe"
    if (-not (Test-Path -LiteralPath $wix)) { $wix = (Get-Command wix).Source }
    & $wix msi decompile "$signed\$asset.msi" -x "$testDir\msi-payload" -o "$testDir\decompiled.wxs"
    if ($LASTEXITCODE -ne 0) { throw "WiX could not extract the MSI payload." }
    Expand-Archive -LiteralPath "$signed\$asset.zip" -DestinationPath "$testDir\zip-payload"
    $msiHashes = (Get-ChildItem -LiteralPath "$testDir\msi-payload" -File -Recurse | Get-FileHash).Hash
    foreach ($name in $executables) {
        $zipHash = (Get-FileHash -LiteralPath "$testDir\zip-payload\$name").Hash
        if ($msiHashes -notcontains $zipHash) {
            throw "MSI does not contain the same executable bytes as the ZIP: $name"
        }
    }

    $unsignedExe = "ps-mcp.exe"
    $rejectedZip = Join-Path $testDir "rejected-zip"
    Assert-SignedPackageFails $rejectedZip "ZIP executable signature is not valid for ${unsignedExe}: NotSigned"
    $unsignedExe = $null

    $rejectMsi = $true
    $rejectedMsi = Join-Path $testDir "rejected-msi"
    Assert-SignedPackageFails $rejectedMsi "signtool verify failed for *\$asset.msi"
    $rejectMsi = $false
    if (Get-ChildItem -LiteralPath $rejectedZip, $rejectedMsi -Force) {
        throw "Failed verification left files in the output directory."
    }

    $unsigned = Join-Path $testDir "unsigned"
    $previousCalls = $signToolCalls.Count
    & $package -OutputDir $unsigned -RequireMsi -SkipBuild
    Assert-PackageChecksums $unsigned
    if ($signToolCalls.Count -ne $previousCalls) { throw "Unsigned packaging invoked SignTool." }
    $unsignedFiles = @("$unsigned\$asset.zip", "$unsigned\$asset.msi", "$unsigned\SHA256SUMS.txt")
    $before = (Get-FileHash -LiteralPath $unsignedFiles).Hash
    Assert-SignedPackageFails $unsigned "Windows signing output already exists: *. Use a new -OutputDir."
    if (Compare-Object $before (Get-FileHash -LiteralPath $unsignedFiles).Hash) {
        throw "Signing attempt modified existing unsigned outputs."
    }

    $blocked = (New-Item -ItemType Directory -Path (Join-Path $testDir "blocked")).FullName
    Set-Content -LiteralPath "$blocked\keep.txt" -Value "unrelated file"
    $promotion.Blocker = Join-Path $blocked "SHA256SUMS.txt"
    Assert-SignedPackageFails $blocked "Could not publish signed Windows artifacts. Use a new -OutputDir.*"
    if (-not $promotion.Lock -or
        (Compare-Object @("keep.txt", "SHA256SUMS.txt") (Get-ChildItem -LiteralPath $blocked -Force).Name) -or
        (Get-Content -LiteralPath "$blocked\keep.txt") -ne "unrelated file" -or
        (Get-Content -LiteralPath $promotion.Blocker) -ne "existing checksum") {
        throw "Failed promotion did not roll back just the newly published files."
    }
    Write-Host "Windows release flow passed: six matching ZIP/MSI executables, ZIP/MSI rejection, unsigned outputs and promotion rollback."
}
finally {
    if ($promotion.Lock) { $promotion.Lock.Dispose() }
    Remove-Item -LiteralPath $testDir -Recurse -Force
}
