function Assert-CodexDesktopReuseIdentity {
    param($Runtime, [int]$ServerProcessId, [string]$ServerStartedAt)
    if ($null -eq $Runtime -or [int]$Runtime.serverProcessId -ne $ServerProcessId -or
        ([DateTimeOffset]$Runtime.startedAt) -ne ([DateTimeOffset]$ServerStartedAt)) {
        throw 'The specified shared App Server generation is no longer available for Desktop reuse.'
    }
}

function New-CodexDesktopRetryStartInfo {
    param([string]$PowerShellPath, [string]$LauncherRoot, [int]$PortNumber, [int]$ServerProcessId,
        [string]$ServerStartedAt, [string]$ProgressPath, [int]$ConnectionStallSeconds = 0)
    $launcher = Join-Path $LauncherRoot 'Start-CodexShared.ps1'
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $PowerShellPath
    $info.Arguments = '-NoLogo -NoProfile -NonInteractive -File "{0}" -NoDialogs -NoSound -RetryStep Desktop -Port {1} -ProgressPath "{2}" -DesktopConnectionStallSeconds {3} -ReuseOnlyServerProcessId {4} -ReuseOnlyServerStartedAt "{5}"' -f `
        $launcher, $PortNumber, $ProgressPath, $ConnectionStallSeconds, $ServerProcessId, $ServerStartedAt
    $info.WorkingDirectory = $LauncherRoot
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    return $info
}

function New-CodexDesktopStartInfo {
    param(
        [Parameter(Mandatory)][string]$DesktopExecutable,
        [Parameter(Mandatory)][string]$WebSocketUrl
    )
    if($WebSocketUrl -notmatch '^ws://127\.0\.0\.1:\d+$'){throw 'Desktop startup requires the exact local shared endpoint.'}
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.FileName=[IO.Path]::GetFullPath($DesktopExecutable)
    $info.WorkingDirectory=Split-Path -Parent $info.FileName
    $info.UseShellExecute=$false
    # Desktop is the requested interactive app, not a background shell/helper.
    $info.WindowStyle=[Diagnostics.ProcessWindowStyle]::Normal
    $info.EnvironmentVariables['CODEX_APP_SERVER_WS_URL']=$WebSocketUrl
    $info.EnvironmentVariables.Remove('CODEX_APP_SERVER_FORCE_CLI')
    # The explicit WebSocket selects the transport. Desktop attaches its own
    # signed browser access context; the launcher never reads that context.
    $info.EnvironmentVariables['CODEX_APP_SERVER_USE_LOCAL_DAEMON']='1'
    $info
}

function Get-CodexDesktopConnectionDecision {
    param([bool]$Connected,[bool]$ServerAlive,[bool]$DesktopAlive,[bool]$Cancelled,[double]$ElapsedSeconds,[int]$TimeoutSeconds=0)
    if($TimeoutSeconds -lt 0){throw 'An optional Desktop connection timeout cannot be negative.'}
    if($Cancelled){throw [OperationCanceledException]::new('Desktop startup was cancelled.')}
    if(-not $ServerAlive){throw 'The owned shared AppServer exited during Desktop initialization.'}
    if(-not $DesktopAlive){throw 'Desktop exited before its shared connection was verified.'}
    if($Connected){return 'ready'}
    # ElapsedSeconds is time since the last positively observed startup stage,
    # not the total startup duration. Activity/repeated errors are not progress.
    if($TimeoutSeconds -gt 0 -and $ElapsedSeconds -ge $TimeoutSeconds){throw 'Desktop initialization made no verified forward progress during the configured inactivity interval.'}
    'pending'
}

function Get-CodexDesktopStartupLogStage {
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Line)
    if($Line -match '\[StdioConnection\] stdio_transport_spawned '){return 10}
    if($Line -notmatch '\[AppServerConnection\]'){return 0}
    if($Line -match 'initialize_handshake_result .*outcome=success .*transportKind=websocket(?: |$)' -and
        ($Line -notmatch '(?:^| )hostId=' -or $Line -match '(?:^| )hostId=local(?: |$)')){return 40}
    if($Line -notmatch '(?:^| )hostId=local(?: |$)'){return 0}
    if($Line -match 'app_server_connection\.state_changed .*initialized=true .*next=connected '){return 50}
    if($Line -match 'Transport start success '){return 30}
    if($Line -match 'Starting app-server connection '){return 20}
    return 0
}

function Get-CodexDesktopLogProcesses {
    param([object[]]$DesktopRoots, [object]$PackageInfo)

    $snapshot = @()
    if ($PackageInfo.PSObject.Properties['DesktopExecutable']) {
        $snapshot = @(Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" -ErrorAction Stop)
    }
    foreach ($desktop in $DesktopRoots) {
        $owned = @{}
        $owned[[int]$desktop.ProcessId] = $desktop
        do {
            $added = $false
            foreach ($candidate in $snapshot) {
                if ($owned.ContainsKey([int]$candidate.ProcessId) -or
                    -not $owned.ContainsKey([int]$candidate.ParentProcessId) -or
                    $candidate.ExecutablePath -ne $PackageInfo.DesktopExecutable) { continue }
                $parent = $owned[[int]$candidate.ParentProcessId]
                if (([DateTimeOffset]$candidate.CreationDate) -lt ([DateTimeOffset]$parent.CreationDate)) { continue }
                $owned[[int]$candidate.ProcessId] = $candidate
                $added = $true
            }
        } while ($added)
        foreach ($process in $owned.Values) {
            [pscustomobject]@{
                ProcessId = $process.ProcessId
                CreationDate = $process.CreationDate
                DesktopActor = "$($desktop.ProcessId)|$(([DateTimeOffset]$desktop.CreationDate).UtcDateTime.Ticks)"
            }
        }
    }
}

function Read-CodexDesktopStartupProgress {
    param(
        [Parameter(Mandatory)][object[]]$DesktopRoots,
        [Parameter(Mandatory)][hashtable]$Offsets,
        [Parameter(Mandatory)][object]$PackageInfo,
        [hashtable]$SharedHandshakeByDesktop,
        [string]$ExpectedWebSocketUrl,
        [hashtable]$SharedEndpointByDesktop
    )
    $logRoots=@(
        (Join-Path $env:LOCALAPPDATA 'Codex\Logs'),
        (Join-Path $env:LOCALAPPDATA ('Packages\'+$PackageInfo.PackageFamilyName+'\LocalCache\Local\Codex\Logs'))
    )
    $maxStage=0
    foreach($root in @(Get-CodexDesktopLogProcesses -DesktopRoots $DesktopRoots -PackageInfo $PackageInfo)){
        $started=[DateTimeOffset]$root.CreationDate
        $days=@($started.LocalDateTime.ToString('yyyy/MM/dd'),$started.UtcDateTime.ToString('yyyy/MM/dd'))|Select-Object -Unique
        foreach($base in $logRoots){foreach($day in $days){
            $directory=Join-Path $base $day
            if(-not (Test-Path -LiteralPath $directory -PathType Container)){continue}
            foreach($file in @(Get-ChildItem -LiteralPath $directory -Force -File -Filter ('codex-desktop-*-'+$root.ProcessId+'-t0-*.log'))){
                $offset=if($Offsets.ContainsKey($file.FullName)){[long]$Offsets[$file.FullName]}else{0L}
                $stream=[IO.File]::Open($file.FullName,[IO.FileMode]::Open,[IO.FileAccess]::Read,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
                $reader=$null
                try {
                    # Directory listings can report an old size while Desktop keeps the log open.
                    if($stream.Length -le $offset){continue}
                    [void]$stream.Seek($offset,[IO.SeekOrigin]::Begin)
                    $reader=[IO.StreamReader]::new($stream)
                    while(-not $reader.EndOfStream){
                        $line=$reader.ReadLine()
                        if($line -notmatch '^(\d{4}-\d{2}-\d{2}T\S+) '){continue}
                        $eventTime=[DateTimeOffset]::MinValue
                        if(-not [DateTimeOffset]::TryParse($Matches[1],[ref]$eventTime) -or $eventTime -lt $started){continue}
                        $stage=Get-CodexDesktopStartupLogStage -Line $line
                        if($null -ne $SharedEndpointByDesktop -and $ExpectedWebSocketUrl){
                            $actor = $root.DesktopActor
                            if($line -match '\[AppServerConnection\]' -and
                                $line -match '(?:^| )host(?:Id|Kind)=local(?: |$)'){
                                if($line -match 'Starting app-server connection |app_server_connection\.websocket_error ' -and
                                    (-not $SharedEndpointByDesktop.ContainsKey($actor) -or
                                        $eventTime -ge $SharedEndpointByDesktop[$actor].At)){
                                    $endpoint = $null
                                    $refused = [regex]::Escape(($ExpectedWebSocketUrl -replace '^ws://',''))
                                    if($line -match 'app_server_connection\.websocket_error ' -and
                                        $line -match '(?:^| )errorCode=ECONNREFUSED(?: |$)' -and
                                        $line -match ('(?:^| )message="connect ECONNREFUSED '+$refused+'"(?: |$)')){
                                        $endpoint = $ExpectedWebSocketUrl
                                    }
                                    $SharedEndpointByDesktop[$actor] = @{ Endpoint = $endpoint; At = $eventTime }
                                }
                            }
                        }
                        if($null -ne $SharedHandshakeByDesktop){
                            $actor = "$($root.ProcessId)|$($started.UtcDateTime.Ticks)"
                            if($line -match '\[AppServerConnection\]' -and
                                $line -match '(?:^| )host(?:Id|Kind)=local(?: |$)' -and
                                $line -match 'Starting app-server connection |app_server_connection\.websocket_error |next=(?:error|disconnected)(?: |$)'){
                                [void]$SharedHandshakeByDesktop.Remove($actor)
                                [void]$SharedHandshakeByDesktop.Remove($root.DesktopActor)
                            }
                            if($stage -eq 40){
                                $SharedHandshakeByDesktop[$actor] = 'websocket-initialized'
                            }
                            elseif($stage -eq 50 -and $SharedHandshakeByDesktop[$actor] -eq 'websocket-initialized'){
                                $SharedHandshakeByDesktop[$actor] = 'local-connected'
                                $SharedHandshakeByDesktop[$root.DesktopActor] = 'local-connected'
                            }
                        }
                        if($stage -gt $maxStage){$maxStage=$stage}
                    }
                    $Offsets[$file.FullName]=$stream.Position
                }finally{if($reader){$reader.Dispose()}else{$stream.Dispose()}}
            }
        }}
    }
    $maxStage
}
