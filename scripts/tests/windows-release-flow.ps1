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
    if ($name -eq $unsignedExe) {
        return Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $LiteralPath
    }
    $original = Get-Item -LiteralPath (Join-Path $repoRoot "target\release\$name")
    $archiveCopy = Get-Item -LiteralPath $LiteralPath
    return @{ Status = if ($archiveCopy.Length -eq ($original.Length + "test signature".Length)) { "Valid" } else { "NotSigned" } }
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
    foreach ($name in ($executables + "installer.msi")) {
        if ($signToolCalls -notcontains "sign $name" -or $signToolCalls -notcontains "verify $name") {
            throw "Missing SignTool sign/verify calls for $name."
        }
    }
    $checksums = Get-FileHash -Algorithm SHA256 -LiteralPath "$signed\$asset.msi", "$signed\$asset.zip" |
        ForEach-Object { "$($_.Hash.ToLower())  $(Split-Path -Leaf $_.Path)" }
    if (Compare-Object $checksums (Get-Content -LiteralPath "$signed\SHA256SUMS.txt")) {
        throw "Checksums do not match final signed artifacts."
    }

    $unsignedExe = "ps-mcp.exe"
    $rejected = Join-Path $testDir "rejected"
    try {
        & $package -OutputDir $rejected -RequireMsi -SkipBuild -Sign
        throw "Signing mode accepted an unsigned archived executable."
    }
    catch {
        if ($_.Exception.Message -ne "ZIP executable signature is not valid for ${unsignedExe}: NotSigned") {
            throw
        }
    }
    if (Test-Path -LiteralPath "$rejected\$asset.zip", "$rejected\$asset.msi", "$rejected\SHA256SUMS.txt" | Where-Object { $_ }) {
        throw "Failed verification left distributable artifacts."
    }
    Write-Host "Windows release flow passed: six extracted executables verified; unsigned archive entry rejected."
}
finally {
    Remove-Item -LiteralPath $testDir -Recurse -Force
}
