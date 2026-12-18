[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$SourceDir,
    [Parameter(Mandatory = $true)][string]$ToolsRoot
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'
$env:GIT_TERMINAL_PROMPT = '0'
$env:NO_COLOR = '1'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# ESP-IDF v6.1 and EIM v0.23.4 are pinned. The EIM binary digest is from
# https://api.github.com/repos/espressif/idf-im-ui/releases/tags/v0.23.4
$SdkRevision = 'fff9895c82d744c7237be8847347bdd1b07c6643'
$EimVersion = 'v0.23.4'
$EimSha256 = '9e64ca9903ff0480cc3a6a121e001012f063e42025c9d02de489a5f6b0a7f65c'
$EimUrl = "https://github.com/espressif/idf-im-ui/releases/download/$EimVersion/eim-cli-windows-x64-$EimVersion.exe"
$script:completed = 0
$script:stage = 'Подготовка окружения Windows'

function Write-Stage([string]$Marker, [string]$Title) {
    $filled = [int][Math]::Floor(18 * $script:completed / 5)
    $bar = ('=' * $filled) + ('.' * (18 - $filled))
    Write-Host "[$Marker] [$bar] $script:completed/5  $Title"
}

function Start-Stage([string]$Title) {
    $script:stage = $Title
    Write-Stage '>' $Title
}

function Complete-Stage {
    $script:completed++
    Write-Stage '+' $script:stage
}

function Note([string]$Message) {
    Write-Host "    · $Message"
}

function Show-EimDetail([string]$Line) {
    # Recognize the pinned EIM's messages without inferring percentages from downloads.
    switch -Regex ($Line) {
        'Cloning ESP-IDF' { Note 'Загружаю исходники ESP-IDF.'; break }
        'Submodule complete:\s+(.+)$' { Note "Подмодуль загружен: $($Matches[1])."; break }
        "Tool '([^']+)' is not installed\. Downloading" { Note "Загружаю $($Matches[1])."; break }
        "Tool '([^']+)' is installed with version .* Reinstalling" { Note "Обновляю $($Matches[1])."; break }
        'Successfully extracted (\S+) to ' { Note "Распакован $($Matches[1])."; break }
        '(\S+\.(?:zip|tar\.(?:gz|xz|bz2|zst)|7z|exe)) (?:checksum )?verified' { Note "Проверен архив $($Matches[1])."; break }
        '(?:Downloading|Installing) (Git|Python)\b' { Note "Подготавливаю $($Matches[1])."; break }
        '(?:The following|Some) prerequisites are not satisfied' { Note 'Устанавливаю необходимые Git и Python.'; break }
        'All prerequisites are satisfied|Prerequisites installed successfully' { Note 'Системные зависимости готовы.'; break }
        'Python environment installed' { Note 'Python-окружение ESP-IDF готово.'; break }
        'Python environment|Python sanity' { Note 'Подготавливаю Python-окружение ESP-IDF.'; break }
    }
}

function Invoke-Checked([string]$File, [string[]]$Arguments, [string]$Failure, [switch]$EimProgress) {
    # Windows PowerShell may convert stderr from native programs into ErrorRecord objects.
    # The native exit status is authoritative; successful tools can emit progress on stderr.
    $ErrorActionPreference = 'Continue'
    if ($EimProgress) {
        & $File @Arguments 2>&1 | ForEach-Object {
            $line = [string]$_
            Write-Host $line
            Show-EimDetail $line
        }
    } else {
        & $File @Arguments | Out-Host
    }
    if ($LASTEXITCODE -ne 0) {
        throw "$Failure (код $LASTEXITCODE)."
    }
}

function Test-Native([string]$File, [string[]]$Arguments) {
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return $false }
    $ErrorActionPreference = 'Continue'
    & $File @Arguments 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}

function Read-Json([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) }
        catch { Note "Не удалось прочитать $Path. Будет восстановлена конфигурация инструментов." }
    }
    return $null
}

function Test-Digest([string]$Path) {
    return (Test-Path -LiteralPath $Path -PathType Leaf) -and
        ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ieq $EimSha256)
}

function Install-Eim {
    if (Test-Digest $EimExe) {
        Note "Использую проверенный ESP-IDF Installation Manager $EimVersion."
        return
    }
    Note "Загружаю ESP-IDF Installation Manager $EimVersion для Windows x64."
    $download = "$EimExe.download"
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $EimUrl -OutFile $download -TimeoutSec 300
        if (-not (Test-Digest $download)) { throw 'Контрольная сумма установщика ESP-IDF не совпадает. Повторите загрузку.' }
        Move-Item -LiteralPath $download -Destination $EimExe -Force
    } finally {
        if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download -Force }
    }
}

function Refresh-PrerequisitePath {
    # EIM installs missing portable Git/Python and updates user PATH. Electron may still
    # have its old environment until it restarts, so refresh only this process's PATH.
    $currentPath = $env:Path
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $paths = @($currentPath, $machinePath, $userPath) -join ';'
    $env:Path = [Environment]::ExpandEnvironmentVariables($paths)
}

function Find-Git($Config) {
    $candidates = @($Config.gitPath, (Join-Path $EimTools 'git\bin\git.exe'))
    $command = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { $candidates += $command.Source }
    foreach ($candidate in $candidates) {
        if ($candidate -and [IO.Path]::IsPathRooted($candidate) -and (Test-Native $candidate @('--version'))) {
            return [IO.Path]::GetFullPath($candidate)
        }
    }
    return $null
}

function Test-Checkout([string]$Git) {
    if (-not $Git -or -not (Test-Path -LiteralPath (Join-Path $Sdk 'tools\idf.py') -PathType Leaf) -or
        -not (Test-Path -LiteralPath (Join-Path $Sdk 'tools\tools.json') -PathType Leaf)) { return $false }
    $ErrorActionPreference = 'Continue'
    $revision = & $Git -C $Sdk rev-parse --verify HEAD 2>$null
    return ($LASTEXITCODE -eq 0 -and [string]$revision -eq $SdkRevision)
}

function Test-SdkTag([string]$Git) {
    # Call only after checking HEAD against the canonical v6.1 commit. The IDF
    # CMake version and the firmware's SD controller patch rely on git describe.
    $ErrorActionPreference = 'Continue'
    & $Git -C $Sdk show-ref --verify --quiet 'refs/tags/v6.1' 2>$null
    $tagStatus = $LASTEXITCODE
    if ($tagStatus -eq 1) {
        Note 'Восстанавливаю локальную метку v6.1 для проверенной ревизии ESP-IDF.'
        & $Git -C $Sdk tag --no-sign v6.1 $SdkRevision | Out-Host
        if ($LASTEXITCODE -ne 0) { return $false }
    } elseif ($tagStatus -ne 0) {
        return $false
    }
    # Never overwrite existing tags, even if they point to the wrong commit.
    $tagRevision = & $Git -C $Sdk rev-parse --verify 'refs/tags/v6.1^{commit}' 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]$tagRevision -ne $SdkRevision) { return $false }
    $description = & $Git -C $Sdk describe --always --tags --dirty '--match=v*.*' 2>$null
    return ($LASTEXITCODE -eq 0 -and [string]$description -match '^v6\.1(?:$|-)')
}

function Test-Submodules([string]$Git) {
    $ErrorActionPreference = 'Continue'
    $lines = @(& $Git -C $Sdk submodule status --recursive 2>$null)
    if ($LASTEXITCODE -ne 0) { return $false }
    return (@($lines | Where-Object { $_ -match '^[+\-U]' }).Count -eq 0)
}

function Move-Incomplete([string]$Path) {
    # Keep incomplete SDK or venv files available for inspection rather than resetting
    # a directory that may have been modified outside the application.
    $saved = "$Path.incomplete-$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
    Move-Item -LiteralPath $Path -Destination $saved
    Note "Неполная установка сохранена в $saved."
}

function Quote-Literal([string]$Value) {
    return "'" + $Value.Replace("'", "''") + "'"
}

function New-Activation([string]$Git, [string]$Activation, [string]$Path) {
    $gitDirLiteral = Quote-Literal (Split-Path -Parent $Git)
    $activationLiteral = Quote-Literal $Activation
    $content = @"
`$env:PATH = $gitDirLiteral + ';' + `$env:PATH
`$env:EIM_SKIP_REGISTRY_SYNC = '1'
. $activationLiteral
"@
    # Windows PowerShell 5.1 needs a BOM if Git was installed in a non-ASCII path.
    [IO.File]::WriteAllText($Path, $content, (New-Object System.Text.UTF8Encoding($true)))
}

function Read-InstalledSdk {
    $config = Read-Json $EimConfig
    $git = Find-Git $config
    if (-not (Test-Checkout $git) -or -not (Test-Submodules $git) -or -not (Test-SdkTag $git)) { return $null }
    $entry = @($config.idfInstalled | Where-Object { $_.path -eq $Sdk -and $_.status -eq 'finished' }) | Select-Object -First 1
    if (-not $entry -or -not $entry.activationScript -or -not $entry.python -or
        -not (Test-Path -LiteralPath $entry.activationScript -PathType Leaf) -or
        -not (Test-Path -LiteralPath $entry.python -PathType Leaf)) { return $null }
    New-Activation $git $entry.activationScript $CandidateActivation
    return @{ git = $git; sdk = $Sdk; activation = $CandidateActivation; python = [IO.Path]::GetFullPath($entry.python) }
}

function Test-SdkTools($Installation) {
    if (-not $Installation) { return $false }
    # Activate in a fresh PowerShell process. This tests the same environment used by
    # the firmware build, without polluting the current shell before a repair attempt.
    $activation = Quote-Literal $Installation.activation
    $sdkPath = Quote-Literal $Installation.sdk
    $pythonPath = Quote-Literal $Installation.python
    $command = @"
`$ErrorActionPreference = 'Stop'
`$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding(`$false)
. $activation
if (`$env:IDF_PATH -ne $sdkPath) { throw 'Incorrect IDF_PATH after activation' }
& $pythonPath -c 'import ssl,sys,venv; sys.exit(sys.version_info < (3,10))'
if (`$LASTEXITCODE -ne 0) { exit 1 }
& $pythonPath (Join-Path $sdkPath 'tools\idf.py') --version
if (`$LASTEXITCODE -ne 0) { exit 1 }
& git.exe --version
if (`$LASTEXITCODE -ne 0) { exit 1 }
& xtensa-esp-elf-gcc.exe --version
if (`$LASTEXITCODE -ne 0) { exit 1 }
& ninja.exe --version
if (`$LASTEXITCODE -ne 0) { exit 1 }
`$cmake = & cmake.exe --version
if (`$LASTEXITCODE -ne 0 -or `$cmake[0] -notmatch '^cmake version (\d+\.\d+)') { exit 1 }
if ([version]`$Matches[1] -lt [version]'3.22') { exit 1 }
`$cmake | Out-Host
exit 0
"@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $ErrorActionPreference = 'Continue'
    & (Join-Path $PSHOME 'powershell.exe') -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded | Out-Host
    return ($LASTEXITCODE -eq 0)
}

function Install-Sdk {
    $config = Read-Json $EimConfig
    $git = Find-Git $config
    $installPath = $SdkBase
    if (Test-Path -LiteralPath $Sdk) {
        if ((Test-Checkout $git) -and (Test-SdkTag $git)) {
            Note 'Использую существующие исходники ESP-IDF v6.1, проверяю подмодули.'
            if (-not (Test-Submodules $git)) {
                Invoke-Checked $git @('-C', $Sdk, 'submodule', 'update', '--init', '--recursive') 'Не удалось восстановить подмодули ESP-IDF'
            }
            $installPath = $Sdk
        } else {
            Move-Incomplete $Sdk
        }
    }
    Note 'EIM установит недостающие Git, Python, SDK и инструменты ESP32-S3. Это может занять несколько минут.'
    $arguments = @(
        '--do-not-track', 'true', '--locale', 'en', '--esp-idf-json-path', $EimDir,
        '--log-file', $EimLog, 'install',
        '--idf-versions', 'v6.1', '--version-name', 'v6.1',
        '--path', $installPath, '--target', 'esp32s3',
        # Use the global Espressif CDN: probing mirror host latency cannot detect
        # a stalled transfer from the regional CDN.
        '--mirror', 'https://dl.espressif.com/github_assets',
        '--non-interactive', 'true', '--install-all-prerequisites', 'true',
        '--recurse-submodules', 'true', '--tool-install-folder-name', $EimTools,
        '--tool-download-folder-name', (Join-Path $ToolsRoot 'dist'),
        '--activation-script-path-override', $EimDir,
        '--python-env-folder-name', 'python',
        '--config-file-save-path', (Join-Path $EimDir 'config.toml'),
        '--force-python-env-upgrade', 'false', '--skip-components-download', 'true'
    )
    Invoke-Checked $EimExe $arguments "Установка ESP-IDF не завершилась. Журнал: $EimLog. Проверьте соединение и повторите подготовку" -EimProgress
    Refresh-PrerequisitePath
}

function Prepare-SerialTools([string]$SdkPython) {
    $venv = Join-Path $SourceDir 'tools\esp\.venv'
    $python = Join-Path $venv 'Scripts\python.exe'
    if (-not (Test-Native $python @('-c', 'import ssl,sys; sys.exit(sys.version_info < (3,10))'))) {
        if (Test-Path -LiteralPath $venv) { Move-Incomplete $venv }
        Invoke-Checked $SdkPython @('-m', 'venv', $venv) 'Не удалось создать окружение esptool'
    }
    $install = @('-m', 'pip', '--disable-pip-version-check', 'install', '-r', $Requirements)
    if (Test-Native $python ($install + '--no-index')) {
        Note 'esptool и pyserial уже установлены.'
    } else {
        Note 'Устанавливаю закреплённые версии esptool и pyserial.'
        Invoke-Checked $python $install 'Не удалось установить инструменты прошивки'
    }
    return $python
}

function Publish-File([string]$Source, [string]$Destination) {
    if (Test-Path -LiteralPath $Destination -PathType Leaf) {
        [IO.File]::Replace($Source, $Destination, [NullString]::Value)
    } else {
        [IO.File]::Move($Source, $Destination)
    }
}

$CandidateActivation = $null
$ManifestTemp = $null
$lock = $null
try {
    Start-Stage 'Подготовка установщика ESP-IDF для Windows'
    if (-not [Environment]::Is64BitOperatingSystem) { throw 'Требуется 64-разрядная Windows.' }
    $SourceDir = [IO.Path]::GetFullPath($SourceDir)
    $ToolsRoot = [IO.Path]::GetFullPath($ToolsRoot)
    $Requirements = Join-Path $SourceDir 'tools\esp\requirements.lock.txt'
    if (-not (Test-Path -LiteralPath $Requirements -PathType Leaf) -or
        -not (Test-Path -LiteralPath (Join-Path $SourceDir 'firmware\CMakeLists.txt') -PathType Leaf)) {
        throw 'Не найдены исходники прошивки или список зависимостей esptool.'
    }
    if ($ToolsRoot -match '[^\x21-\x7e]') { throw 'Для ESP-IDF нужен каталог инструментов без пробелов и национальных символов.' }
    $EimDir = Join-Path $ToolsRoot 'eim'
    $EimTools = Join-Path $ToolsRoot 'espressif-tools'
    $EimConfig = Join-Path $EimDir 'eim_idf.json'
    $EimLog = Join-Path $EimDir 'eim.log'
    $EimExe = Join-Path $EimDir "eim-cli-windows-x64-$EimVersion.exe"
    $SdkBase = Join-Path $ToolsRoot 'sdk'
    $Sdk = Join-Path $SdkBase 'v6.1\esp-idf'
    $CandidateActivation = Join-Path $ToolsRoot ("activate-$([Guid]::NewGuid().ToString('N')).ps1")
    $ManifestTemp = Join-Path $ToolsRoot ("toolchain-$([Guid]::NewGuid().ToString('N')).tmp")
    foreach ($directory in @($ToolsRoot, $EimDir, $EimTools, $SdkBase)) {
        [IO.Directory]::CreateDirectory($directory) | Out-Null
    }
    try {
        $lock = [IO.File]::Open((Join-Path $ToolsRoot 'prepare.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch { throw 'Подготовка инструментов уже выполняется или каталог недоступен. Закройте другую копию FCPLCn Flasher и повторите.' }
    Refresh-PrerequisitePath
    Install-Eim
    Complete-Stage

    Start-Stage 'ESP-IDF v6.1, Git, Python и инструменты ESP32-S3'
    $installation = Read-InstalledSdk
    $sdkReady = Test-SdkTools $installation
    if ($sdkReady) {
        Note 'Совместимый ESP-IDF уже установлен.'
    } else {
        # An invalid installation must not be presented as ready during or after repair.
        $previousManifest = Join-Path $ToolsRoot 'toolchain.json'
        if (Test-Path -LiteralPath $previousManifest -PathType Leaf) {
            Remove-Item -LiteralPath $previousManifest -Force
        }
        Install-Sdk
        $installation = Read-InstalledSdk
        if (-not $installation) { throw "Установка ESP-IDF не содержит проверенного SDK v6.1, активации и Python. Журнал: $EimLog." }
    }
    Complete-Stage

    Start-Stage 'Проверка компилятора, CMake и Ninja'
    if (-not $sdkReady -and -not (Test-SdkTools $installation)) {
        throw "Не удалось активировать и проверить SDK ESP32-S3. Журнал: $EimLog. Повторите подготовку."
    }
    Note 'ESP-IDF v6.1 и инструменты сборки готовы.'
    Complete-Stage

    Start-Stage 'Инструменты прошивки по USB'
    $serialPython = Prepare-SerialTools $installation.python
    Complete-Stage

    Start-Stage 'Проверка готовности инструментов ПЛК'
    Invoke-Checked $serialPython @('-m', 'pip', 'check') 'Проверка зависимостей esptool завершилась с ошибкой'
    Invoke-Checked $serialPython @('-m', 'esptool', 'version') 'Не удалось запустить esptool'
    Invoke-Checked $serialPython @('-c', 'import serial; print(serial.VERSION)') 'Не удалось загрузить pyserial'
    $activation = Join-Path $ToolsRoot 'activate.ps1'
    $manifest = @{ schemaVersion = 1; sdk = $installation.sdk; activation = $activation; python = $installation.python }
    $json = $manifest | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($ManifestTemp, $json, (New-Object System.Text.UTF8Encoding($false)))
    Publish-File $CandidateActivation $activation
    Publish-File $ManifestTemp (Join-Path $ToolsRoot 'toolchain.json')
    Complete-Stage
    exit 0
} catch {
    Write-Stage '!' "Сбой на этапе «$script:stage»."
    [Console]::Error.WriteLine("FCPLCn: $($_.Exception.Message)")
    exit 1
} finally {
    if ($lock) { $lock.Dispose() }
    foreach ($temporary in @($CandidateActivation, $ManifestTemp)) {
        if ($temporary -and (Test-Path -LiteralPath $temporary -PathType Leaf)) {
            Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
        }
    }
}
