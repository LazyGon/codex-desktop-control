[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[0-9a-f-]{36}$')]
    [string]$WaitForThreadId,

    [Parameter(Mandatory)]
    [ValidatePattern('^[0-9a-f-]{36}$')]
    [string]$VerifyThreadId,

    [guid]$OperationId = [guid]::NewGuid(),

    [ValidateRange(0, 2147483647)]
    [int]$TurnTimeoutSeconds = 0,

    [ValidateRange(0, 2147483647)]
    [int]$RestartTimeoutSeconds = 0,

    [switch]$SkipTurnWait
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$launcherRoot = $PSScriptRoot
. (Join-Path $launcherRoot 'CodexDesktopStartup.ps1')
. (Join-Path $launcherRoot 'CodexDesktopShutdown.ps1')
. (Join-Path $launcherRoot 'CodexRuntimeHandoff.ps1')
$repositoryRoot = Split-Path -Parent $launcherRoot
$runtimeStatePath = Join-Path $launcherRoot 'state\current.json'
$operationsRoot = Join-Path $launcherRoot 'state\project-repairs'
$operationRoot = Join-Path $operationsRoot $OperationId.ToString()
$progressPath = Join-Path $operationRoot 'desktop-progress.json'
$syncResultPath = "$progressPath.project-sync.json"
$maintenanceResultPath = Join-Path $operationRoot 'result.json'
$maintenanceLogPath = Join-Path $operationRoot 'repair.log'
$threadStatusScript = Join-Path $launcherRoot 'read-thread-status.mjs'

function Write-MaintenanceLog {
    param([Parameter(Mandatory)][string]$Message)

    $line = '{0} {1}' -f ([DateTimeOffset]::Now.ToString('o')), $Message
    Add-Content -LiteralPath $maintenanceLogPath -Value $line -Encoding UTF8
}

function Write-MaintenanceResult {
    param([Parameter(Mandatory)][System.Collections.IDictionary]$Result)

    Write-CodexHandoffJson $maintenanceResultPath $Result
}

function Get-DesktopProcesses {
    param([Parameter(Mandatory)][string]$DesktopExecutable)

    $pattern = '^"?' + [regex]::Escape($DesktopExecutable) + '"?(?:\s|$)'
    @(
        Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine -match $pattern }
    )
}

function Get-DesktopRootProcesses {
    param([Parameter(Mandatory)][string]$DesktopExecutable)

    @(
        Get-DesktopProcesses -DesktopExecutable $DesktopExecutable |
            Where-Object { $_.CommandLine -notmatch '(?:^|\s)--type=' }
    )
}

function Test-ReadyEndpoint {
    param([Parameter(Mandatory)][string]$ReadyUrl)

    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri $ReadyUrl -TimeoutSec 2
        $response.StatusCode -eq 200
    }
    catch {
        $false
    }
}

function Wait-ForCurrentTurn {
    $nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
    $deadline = if ($TurnTimeoutSeconds) { [DateTimeOffset]::Now.AddSeconds($TurnTimeoutSeconds) } else { [DateTimeOffset]::MaxValue }
    while ([DateTimeOffset]::Now -lt $deadline) {
        $runtimeState = Get-Content -LiteralPath $runtimeStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $snapshotText = @(
            & $nodeExecutable $threadStatusScript `
                --endpoint $runtimeState.websocketUrl `
                --thread $WaitForThreadId 2>&1
        )
        if ($LASTEXITCODE -eq 0) {
            try {
                $snapshot = ($snapshotText -join [Environment]::NewLine) | ConvertFrom-Json
                if ($snapshot.id -eq $WaitForThreadId -and $snapshot.status -in @('idle','notLoaded','systemError')) {
                    Write-MaintenanceLog "Target turn completed. threadId=$WaitForThreadId status=$($snapshot.status)"
                    return
                }
            }
            catch {
                Write-MaintenanceLog "Unable to parse target status; retrying. error=$($_.Exception.Message)"
            }
        }
        Start-Sleep -Seconds 1
    }
    throw "Target task remained active for $TurnTimeoutSeconds seconds: $WaitForThreadId"
}

function Assert-CurrentDesktopConnection {
    if (-not (Test-Path -LiteralPath $runtimeStatePath -PathType Leaf)) {
        throw "Shared launcher state is missing: $runtimeStatePath"
    }
    $state = Get-Content -LiteralPath $runtimeStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.websocketUrl -ne 'ws://127.0.0.1:8798' -or
        $state.readyUrl -ne 'http://127.0.0.1:8798/readyz') {
        throw "Unexpected app-server endpoint: $($state.websocketUrl)"
    }
    if ($state.desktopConnectionVerified -ne $true) {
        throw 'The current Desktop WebSocket connection is not verified.'
    }
    if (-not (Test-ReadyEndpoint -ReadyUrl $state.readyUrl)) {
        throw "The current app-server is not ready: $($state.readyUrl)"
    }
    $listeners = @(Get-NetTCPConnection -LocalPort 8798 -State Listen -ErrorAction Stop)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or
        [int]$listeners[0].OwningProcess -ne [int]$state.serverProcessId) {
        throw 'The recorded shared App Server does not own the exact loopback listener.'
    }
    $serverProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$($state.serverProcessId)"
    if ($null -eq $serverProcess -or $serverProcess.ExecutablePath -ne $state.serverExecutable) {
        throw 'The live app-server executable does not match launcher state.'
    }
    $desktopRoots = @(Get-DesktopRootProcesses -DesktopExecutable $state.desktopExecutable)
    if ($desktopRoots.Count -eq 0) {
        throw 'No current Codex Desktop root process was found.'
    }
    $desktopPeers = @(Get-NetTCPConnection -RemotePort 8798 -State Established -ErrorAction SilentlyContinue |
        Where-Object { $_.RemoteAddress -eq '127.0.0.1' -and $_.OwningProcess -in $state.desktopProcessIds })
    if (-not $desktopPeers.Count) { throw 'There is no live shared socket for the recorded Desktop.' }
    [pscustomobject]@{
        State = $state
        DesktopRoots = $desktopRoots
    }
}

function Get-OwnedRepairDesktop {
    param($Current)
    if ($Current.DesktopRoots.Count -ne 1) { throw 'Exactly one Desktop root must be recorded.' }
    $root = $Current.DesktopRoots[0]
    $desktop = Get-Process -Id $root.ProcessId -ErrorAction Stop
    $null = $desktop.Handle
    $owner = Invoke-CimMethod -InputObject $root -MethodName GetOwnerSid
    if ($root.ProcessId -notin $Current.State.desktopProcessIds -or
        $owner.ReturnValue -ne 0 -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -or
        $desktop.SessionId -ne (Get-Process -Id $PID).SessionId -or $desktop.Path -ne $Current.State.desktopExecutable) {
        $desktop.Dispose()
        throw 'The recorded Desktop root identity or Windows owner changed.'
    }
    return $desktop
}

function Assert-NoActiveRepairThreads {
    param([string]$Endpoint)
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $null = & $node $threadStatusScript --endpoint $Endpoint --thread $WaitForThreadId --require-idle-threads
    if ($LASTEXITCODE -ne 0) { throw 'Could not confirm that the shared tasks are idle. No Desktop close was sent.' }
}

function Wait-ForNormalDesktopExit {
    param([Diagnostics.Process]$Desktop)
    if ($RestartTimeoutSeconds -eq 0) {
        $Desktop.WaitForExit()
        return
    }
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    while (-not $Desktop.WaitForExit(250)) {
        if ($elapsed.Elapsed.TotalSeconds -ge $RestartTimeoutSeconds) {
            throw 'Desktop is still running at the supplied observation deadline.'
        }
    }
}

function Assert-RepairedAssignment {
    param(
        [Parameter(Mandatory)][string]$ThreadId,
        [Parameter(Mandatory)][string]$WebSocketUrl
    )

    $codexStateRoot = if ([string]::IsNullOrWhiteSpace($env:CODEX_HOME)) {
        Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex'
    }
    else {
        [IO.Path]::GetFullPath($env:CODEX_HOME)
    }
    $globalStatePath = Join-Path $codexStateRoot '.codex-global-state.json'
    $bridgeStatePath = Join-Path $repositoryRoot 'discord-bridge\data\state.json'
    $syncScript = Join-Path $launcherRoot 'sync-desktop-projects.mjs'
    $nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
    $verificationText = @(
        & $nodeExecutable $syncScript `
            --dry-run `
            --endpoint $WebSocketUrl `
            --global-state $globalStatePath `
            --bridge-state $bridgeStatePath `
            --verify-thread $ThreadId 2>&1
    )
    if ($LASTEXITCODE -ne 0) {
        throw "Target task assignment verification failed: $($verificationText -join [Environment]::NewLine)"
    }
    $verification = ($verificationText -join [Environment]::NewLine) | ConvertFrom-Json
    if ($verification.ok -ne $true -or $verification.changed -ne $false) {
        throw "Project reconciliation is not idempotent after restart: $($verificationText -join ' ')"
    }
    $verification.verifiedThread
}

$mutex = [Threading.Mutex]::new($false, 'Local\CodexSharedDesktopProjectRepair-8798')
$locked = $false
$desktop = $null
$worker = $null
$result = $null
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] {
        $locked = $true
        throw 'A previous repair ended without releasing its mutex. Reconcile its receipt before another launch.'
    }
    if (-not $locked) { throw 'A Desktop project repair already owns this session.' }
    New-Item -ItemType Directory -Path $operationsRoot -Force | Out-Null
    New-Item -ItemType Directory -Path $operationRoot | Out-Null
    $result = [ordered]@{
        operationId = $OperationId.ToString(); phase = 'prepared'; ok = $false
        waitThreadId = $WaitForThreadId; verifyThreadId = $VerifyThreadId
        logPath = $maintenanceLogPath; progressPath = $progressPath
    }
    Write-MaintenanceResult $result
    $initial = Assert-CurrentDesktopConnection
    if (-not $SkipTurnWait) { Wait-ForCurrentTurn }
    $current = Assert-CurrentDesktopConnection
    $serverId = [int]$initial.State.serverProcessId
    $startedAt = ([DateTimeOffset]$initial.State.startedAt).ToString('o')
    Assert-CodexDesktopReuseIdentity $current.State $serverId $startedAt
    $desktop = Get-OwnedRepairDesktop $current
    $desktopStartedAt = $desktop.StartTime.ToUniversalTime()
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $info = New-CodexDesktopRetryStartInfo $shell $launcherRoot 8798 $serverId $startedAt $progressPath $RestartTimeoutSeconds
    Assert-CodexDesktopReuseIdentity (Read-CodexHandoffJson $runtimeStatePath) $serverId $startedAt
    Assert-NoActiveRepairThreads $current.State.websocketUrl

    $result.serverProcessId = $serverId
    $result.serverStartedAt = $startedAt
    $result.oldDesktopPid = $desktop.Id
    $result.oldDesktopStartFileTime = $desktopStartedAt.ToFileTimeUtc().ToString()
    $result.phase = 'desktop-close-claimed'
    Write-MaintenanceResult $result
    Write-MaintenanceLog "Normal Desktop shutdown requested. pid=$($desktop.Id)"
    $normalClose = @{
        ProcessId = $desktop.Id
        ExpectedExecutable = $current.State.desktopExecutable
        ExpectedStartTimeUtc = $desktopStartedAt.ToString('o')
        Execute = $true
    }
    $shutdown = Invoke-CodexDesktopNormalShutdown @normalClose
    if (-not $shutdown.ShutdownRequested -or $shutdown.ReturnCode -ne 0) {
        throw "Desktop normal shutdown was not confirmed. code=$($shutdown.ReturnCode)"
    }
    Wait-ForNormalDesktopExit $desktop

    $result.phase = 'desktop-start-claimed'
    Write-MaintenanceResult $result
    $worker = [Diagnostics.Process]::Start($info)
    if ($null -eq $worker) { throw 'Desktop retry worker start could not be confirmed.' }
    $result.workerPid = $worker.Id
    $result.phase = 'desktop-started'
    Write-MaintenanceResult $result
    Write-MaintenanceLog "Desktop retry worker started. pid=$($worker.Id)"
    $worker.WaitForExit()
    if ($worker.ExitCode -ne 0) { throw "Desktop retry worker returned $($worker.ExitCode). See $progressPath." }
    $progress = Read-CodexHandoffJson $progressPath
    if ($null -eq $progress -or $progress.phase -ne 'ready' -or $progress.supervisorProcessId -ne $worker.Id) {
        throw 'The Desktop retry worker did not prove reattachment.'
    }
    $restarted = Assert-CurrentDesktopConnection
    Assert-CodexDesktopReuseIdentity $restarted.State $serverId $startedAt
    $newDesktop = Get-OwnedRepairDesktop $restarted
    try {
        if ($newDesktop.StartTime.ToUniversalTime() -le $desktopStartedAt) { throw 'The observed Desktop is not a successor.' }
        $result.newDesktopPid = $newDesktop.Id
    }
    finally { $newDesktop.Dispose() }
    $syncResult = Read-CodexHandoffJson $syncResultPath
    if ($null -eq $syncResult -or $syncResult.ok -ne $true) { throw 'This Desktop worker did not prove project synchronization.' }
    $assignment = Assert-RepairedAssignment -ThreadId $VerifyThreadId -WebSocketUrl $restarted.State.websocketUrl
    if ($assignment.threadId -ne $VerifyThreadId) { throw 'Verified assignment identity mismatch.' }
    $result.assignment = $assignment
    $result.desktopConnectionVerified = $true
    $result.phase = 'completed'
    $result.ok = $true
    $result.completedAt = [DateTimeOffset]::Now.ToString('o')
    Write-MaintenanceResult $result
    [pscustomobject]@{ OperationId = $OperationId; ResultPath = $maintenanceResultPath; Ok = $true }
}
catch {
    if ($null -ne $result) {
        $result.error = $_.Exception.Message
        $result.completedAt = [DateTimeOffset]::Now.ToString('o')
        Write-MaintenanceResult $result
        Write-MaintenanceLog "ERROR $($result.error)"
    }
    throw
}
finally {
    if ($null -ne $desktop) { $desktop.Dispose() }
    if ($null -ne $worker) { $worker.Dispose() }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
