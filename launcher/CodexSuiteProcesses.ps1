function Select-CodexSuiteProcesses {
    param(
        [Parameter(Mandatory)][object[]]$Processes,
        [Parameter(Mandatory)][string]$LauncherRoot,
        [Parameter(Mandatory)][object]$PackageInfo,
        [int[]]$ExcludeProcessIds = @()
    )

    $excluded = [Collections.Generic.HashSet[int]]::new()
    foreach ($processId in $ExcludeProcessIds) { $null = $excluded.Add($processId) }
    $launcherExecutable = Join-Path $LauncherRoot 'CodexSharedLauncher.exe'
    $launcherScript = Join-Path $LauncherRoot 'Start-CodexShared.ps1'
    $bridgeRoot = Join-Path (Split-Path -Parent $LauncherRoot) 'discord-bridge'
    $bridgeHost = Join-Path $bridgeRoot 'CodexDiscordRemoteHost.exe'
    $desktopExecutable = [string]$PackageInfo.DesktopExecutable

    @($Processes | Where-Object {
        $processId = [int]$_.ProcessId
        if ($excluded.Contains($processId)) { return $false }
        $executable = [string]$_.ExecutablePath
        $commandLine = [string]$_.CommandLine
        $isCodexDesktop = $executable -and (
            $executable -ieq $desktopExecutable -or
            ($executable -match '(?i)\\WindowsApps\\OpenAI\.Codex_[^\\]+\\ChatGPT\.exe$')
        )
        $isSharedAppServer = $executable -and
            [IO.Path]::GetFileName($executable) -ieq 'codex.exe' -and
            $commandLine -match '(?i)\bapp-server\b' -and
            $commandLine -match '(?i)ws://127\.0\.0\.1:8798(?:\s|"|$)'
        ($executable -and $executable -ieq $launcherExecutable) -or
        $isCodexDesktop -or
        $isSharedAppServer -or
        ($commandLine -and $commandLine.IndexOf($launcherScript, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
        ($executable -and $executable -ieq $bridgeHost)
    })
}

function Get-CodexSuiteProcesses {
    param(
        [Parameter(Mandatory)][string]$LauncherRoot,
        [Parameter(Mandatory)][object]$PackageInfo,
        [int[]]$ExcludeProcessIds = @()
    )

    Select-CodexSuiteProcesses -Processes @(Get-CimInstance Win32_Process) `
        -LauncherRoot $LauncherRoot -PackageInfo $PackageInfo -ExcludeProcessIds $ExcludeProcessIds
}

function Stop-CodexSuiteProcesses {
    param(
        [Parameter(Mandatory)][string]$LauncherRoot,
        [Parameter(Mandatory)][object]$PackageInfo,
        [int[]]$ExcludeProcessIds = @()
    )

    Stop-ScheduledTask -TaskName 'Codex Discord Remote' -ErrorAction SilentlyContinue
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        $targets = @(Get-CodexSuiteProcesses -LauncherRoot $LauncherRoot -PackageInfo $PackageInfo `
            -ExcludeProcessIds $ExcludeProcessIds)
        if ($targets.Count -eq 0) { return }
        foreach ($target in $targets) {
            & taskkill.exe /PID ([int]$target.ProcessId) /T /F 2>$null | Out-Null
        }
        Start-Sleep -Milliseconds 250
    }
    $remaining = @(Get-CodexSuiteProcesses -LauncherRoot $LauncherRoot -PackageInfo $PackageInfo `
        -ExcludeProcessIds $ExcludeProcessIds)
    if ($remaining.Count -gt 0) {
        throw "Codex関連アプリを全て強制終了できませんでした: $($remaining.ProcessId -join ', ')"
    }
}
