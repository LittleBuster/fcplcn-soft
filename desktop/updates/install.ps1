[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)][string]$Target,
    [Parameter(Mandatory = $true)][string]$Replacement,
    [Parameter(Mandatory = $true)][string]$Backup,
    [Parameter(Mandatory = $true)][string]$StagingDirectory,
    [Parameter(Mandatory = $true)][string]$Workspace,
    [Parameter(Mandatory = $true)][string]$Identity
)

$ErrorActionPreference = 'Stop'
$product = $env:FCPLCN_HOME_UPDATE_PRODUCT
Remove-Item Env:FCPLCN_HOME_UPDATE_PRODUCT -ErrorAction SilentlyContinue
$log = Join-Path $Workspace 'install-error.txt'
$ready = Join-Path $Workspace 'helper-ready'
$ack = Join-Path $Workspace 'relaunch-ready'
$oldLength, $oldVersion = $Identity -split ':', 2
$newLength = (Get-Item -LiteralPath $Replacement).Length
$newVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($Replacement).ProductVersion
$oldExited = $false
$lockReleased = $false

function Log([string]$Message) {
    Add-Content -LiteralPath $log -Value $Message -Encoding UTF8
}

function Matches([string]$File, [long]$Length, [string]$Version) {
    try {
        $entry = Get-Item -LiteralPath $File -Force
        if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.Length -ne $Length) { return $false }
        $metadata = [Diagnostics.FileVersionInfo]::GetVersionInfo($File)
        return $metadata.ProductName -ceq $product -and $metadata.ProductVersion -ceq $Version
    } catch { return $false }
}

function Notify-Failure([string]$Message) {
    $messageText = "${product}: $Message`nLog: $log"
    Log $messageText
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show($messageText, $product)
    } catch { }
}

function Start-App {
    return (Start-Process -FilePath $Target -WorkingDirectory (Split-Path -Parent $Target) -PassThru)
}

function Relaunch-Previous {
    Remove-Item Env:FCPLCN_HOME_UPDATE_RELAUNCH_READY -ErrorAction SilentlyContinue
    Remove-Item Env:FCPLCN_HOME_UPDATE_VERSION -ErrorAction SilentlyContinue
    $env:FCPLCN_HOME_UPDATE_ERROR = "Не удалось установить обновление $product. Предыдущая версия восстановлена. Журнал: $log"
    Log $env:FCPLCN_HOME_UPDATE_ERROR
    try {
        $process = Start-App
        if ($process.WaitForExit(3000)) { throw "Previous application exited (code $($process.ExitCode))." }
    } catch { Notify-Failure "Previous version restored but could not be launched: $($_.Exception.Message)" }
}

function Rollback([string]$Reason) {
    Log "Replacement failed: $Reason"
    try {
        if (-not (Matches $Backup $oldLength $oldVersion)) { throw "Invalid backup: $Backup" }
        if (Test-Path -LiteralPath $Target) {
            if (-not (Matches $Target $newLength $newVersion)) { throw 'Installation target changed; it will not be overwritten.' }
            # Keep the rejected executable until the old executable is restored.
            [IO.File]::Move($Target, (Join-Path $StagingDirectory 'rejected.exe'))
        }
        [IO.File]::Move($Backup, $Target)
        Remove-Item -LiteralPath $StagingDirectory -Recurse -Force -ErrorAction SilentlyContinue
        Relaunch-Previous
    } catch { Notify-Failure "Could not restore the previous version: $($_.Exception.Message). Backup: $Backup" }
    exit 1
}

try {
    if (-not (Matches $Target $oldLength $oldVersion) -or -not (Matches $Replacement $newLength $newVersion) -or (Test-Path -LiteralPath $Backup)) {
        throw 'Installation target or staged application is invalid.'
    }
    # The detached script is outside the NSIS extraction directory. Confirm
    # readiness before Electron exits, then wait for the real process to stop.
    $marker = [IO.File]::Open($ready, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $marker.Dispose()
    $oldProcess = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($oldProcess -and -not $oldProcess.WaitForExit(120000)) { throw 'The running application did not exit.' }
    $oldExited = $true

    # The portable launcher waits for Electron and removes its extracted files.
    # The original EXE is still locked until that wrapper has exited as well.
    $deadline = [DateTime]::UtcNow.AddSeconds(120)
    $installed = $false
    while ([DateTime]::UtcNow -lt $deadline) {
        if (-not (Matches $Target $oldLength $oldVersion)) { throw 'Installation target changed.' }
        try {
            $probe = [IO.File]::Open($Target, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            $probe.Dispose()
            $lockReleased = $true
        } catch { Start-Sleep -Milliseconds 500; continue }
        try {
            # On NTFS, File.Replace creates the backup and installs the new EXE
            # in one same-volume operation.
            [IO.File]::Replace($Replacement, $Target, $Backup, $true)
            $installed = $true
            break
        } catch {
            $cause = $_.Exception
            while ($cause.InnerException) { $cause = $cause.InnerException }
            $code = $cause.HResult -band 0xffff
            if ($code -in @(1, 50, 87) -and (Matches $Target $oldLength $oldVersion) -and -not (Test-Path -LiteralPath $Backup)) {
                # FAT/exFAT may not implement ReplaceFile. Each move still
                # stays on the same volume and the old file remains available.
                [IO.File]::Move($Target, $Backup)
                try { [IO.File]::Move($Replacement, $Target) } catch { Rollback $_.Exception.Message }
                $installed = $true
                break
            }
            if (Test-Path -LiteralPath $Backup) {
                if (Matches $Target $oldLength $oldVersion) { Remove-Item -LiteralPath $Backup -Force }
                else { Rollback $_.Exception.Message }
            }
            Log "Replacement attempt failed ($code): $($cause.Message)"
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $installed) { throw 'The portable executable is still locked or cannot be replaced.' }

    $env:FCPLCN_HOME_UPDATE_RELAUNCH_READY = $ack
    Remove-Item Env:FCPLCN_HOME_UPDATE_ERROR -ErrorAction SilentlyContinue
    try { $newProcess = Start-App } catch { Rollback $_.Exception.Message }
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    while (-not (Test-Path -LiteralPath $ack -PathType Leaf)) {
        if ($newProcess.HasExited) {
            if (Test-Path -LiteralPath $ack -PathType Leaf) { break }
            Rollback "New application exited before startup confirmation (code $($newProcess.ExitCode))."
        }
        if ([DateTime]::UtcNow -ge $deadline) {
            # Only the process created by Start-App and its descendants are
            # eligible for cancellation. Keep the backup if that fails.
            $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
            & $taskkill '/PID' "$($newProcess.Id)" '/T' '/F' | Out-Null
            if ($LASTEXITCODE -eq 0 -and $newProcess.WaitForExit(5000)) {
                Rollback 'New application did not confirm startup.'
            }
            Notify-Failure "New application is running but did not confirm startup. Backup: $Backup"
            exit 1
        }
        Start-Sleep -Milliseconds 500
    }
    Set-Location -LiteralPath (Split-Path -Parent $Target)
    Remove-Item -LiteralPath $StagingDirectory -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Workspace -Recurse -Force -ErrorAction SilentlyContinue
    exit 0
} catch {
    Log $_.Exception.Message
    if ($oldExited -and $lockReleased -and (Matches $Target $oldLength $oldVersion)) { Relaunch-Previous }
    else { Notify-Failure $_.Exception.Message }
    exit 1
}
