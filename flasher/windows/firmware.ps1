[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('tools', 'build', 'flash')]
    [string]$Action,
    [Parameter(Mandatory = $true)]
    [string]$SourceDir,
    [Parameter(Mandatory = $true)]
    [string]$ToolsRoot,
    [string]$Profile,
    [string]$Port,
    [int]$Baud = 115200
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'
$env:NO_COLOR = '1'
$env:TERM = 'dumb'

function Require-Path([string]$Path, [string]$Kind = 'Leaf') {
    if ($Path -notmatch '^[A-Za-z]:\\[\x21-\x7e]*$' -or !(Test-Path -LiteralPath $Path -PathType $Kind)) {
        throw "The ESP-IDF toolchain is missing or has an invalid path. Prepare ESP-IDF again. ($Path)"
    }
}

try {
    Require-Path $SourceDir 'Container'
    $temporary = Join-Path (Split-Path -Parent $ToolsRoot) 'tmp'
    [void](New-Item -ItemType Directory -Force -Path $temporary)
    $env:TEMP = $temporary
    $env:TMP = $temporary
    if ($Action -eq 'tools') {
        & (Join-Path $PSScriptRoot 'prepare.ps1') -SourceDir $SourceDir -ToolsRoot $ToolsRoot
        exit $LASTEXITCODE
    }

    $manifestPath = Join-Path $ToolsRoot 'toolchain.json'
    if (!(Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw 'ESP-IDF is not prepared. Use the Prepare ESP-IDF button.'
    }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.schemaVersion -ne 1) { throw 'Unsupported ESP-IDF installation metadata. Prepare ESP-IDF again.' }
    Require-Path $manifest.sdk 'Container'
    Require-Path (Join-Path $manifest.sdk 'tools\idf.py')
    $version = Get-Content -LiteralPath (Join-Path $manifest.sdk 'tools\cmake\version.cmake') -Raw
    if ($version -notmatch 'set\(IDF_VERSION_MAJOR\s+6\)' -or $version -notmatch 'set\(IDF_VERSION_MINOR\s+1\)') {
        throw 'ESP-IDF v6.1 is required. Prepare ESP-IDF again.'
    }
    Require-Path $manifest.activation
    Require-Path $manifest.python

    . $manifest.activation
    $ErrorActionPreference = 'Stop'
    $env:ESP_IDF_SDK_DIR = $manifest.sdk
    $env:IDF_PATH = $manifest.sdk.Replace('\', '/')
    $env:PYTHONUTF8 = '1'
    $env:PYTHONUNBUFFERED = '1'
    Set-Location -LiteralPath $SourceDir

    $profiles = Get-Content -LiteralPath (Join-Path $SourceDir 'config\firmware-profiles.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if (!$Profile -or $profiles.PSObject.Properties.Name -cnotcontains $Profile) { throw 'Unknown FCPLCn board profile.' }
    $arguments = @((Join-Path $SourceDir 'deploy\python\firmware.py'), $Action, '--profile', $Profile)
    if ($Action -eq 'flash') {
        if ($Port -cnotmatch '^COM[1-9][0-9]*$') { throw 'Select a local COM port.' }
        if ($Baud -lt 115200 -or $Baud -gt 2000000) { throw 'Firmware baud must be 115200-2000000.' }
        $arguments += @('--port', $Port, '--baud', "$Baud", '--yes')
    }
    & $manifest.python @arguments
    exit $LASTEXITCODE
} catch {
    [Console]::Error.WriteLine("FCPLCn: $($_.Exception.Message)")
    exit 1
}
