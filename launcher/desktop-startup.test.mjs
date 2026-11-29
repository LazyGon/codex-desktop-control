import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
const root=path.dirname(fileURLToPath(import.meta.url));
const literal=v=>`'${v.replaceAll("'","''")}'`;
function run(script){return execFileSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop'; . ${literal(path.join(root,'CodexDesktopStartup.ps1'))}; ${script}`],{encoding:'utf8'}).trim()}
test('Desktop receives an explicit endpoint without Explorer or permanent setting changes',()=>{
 const value=JSON.parse(run("$env:CODEX_APP_SERVER_FORCE_CLI='1'; $env:CODEX_APP_SERVER_USE_LOCAL_DAEMON='parent'; $env:CODEX_APP_SERVER_WS_URL='ws://127.0.0.1:1'; $i=New-CodexDesktopStartInfo -DesktopExecutable 'C:\\fixture\\ChatGPT.exe' -WebSocketUrl 'ws://127.0.0.1:8798'; @{exe=$i.FileName;shell=$i.UseShellExecute;endpoint=$i.EnvironmentVariables['CODEX_APP_SERVER_WS_URL'];force=$i.EnvironmentVariables.ContainsKey('CODEX_APP_SERVER_FORCE_CLI');daemon=$i.EnvironmentVariables['CODEX_APP_SERVER_USE_LOCAL_DAEMON'];parentEndpoint=$env:CODEX_APP_SERVER_WS_URL;parentDaemon=$env:CODEX_APP_SERVER_USE_LOCAL_DAEMON}|ConvertTo-Json"));
 assert.equal(value.shell,false);assert.equal(value.endpoint,'ws://127.0.0.1:8798');assert.equal(value.force,false);assert.equal(value.daemon,'1');assert.equal(value.parentEndpoint,'ws://127.0.0.1:1');assert.equal(value.parentDaemon,'parent');
});
test('project repair invokes the Desktop worker directly with its own progress path and server generation', (t) => {
 const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop repair '));
 const script = path.join(directory, 'Start-CodexShared.ps1');
 const observed = path.join(directory, 'repair progress.json');
 const born = '2026-11-29T05:00:00+09:00';
 t.after(() => {
  for (const file of [script, observed]) if (fs.existsSync(file)) fs.unlinkSync(file);
  fs.rmdirSync(directory);
 });
 fs.writeFileSync(script, [
  'param([switch]$NoDialogs,[switch]$NoSound,[string]$RetryStep,[int]$Port,[string]$ProgressPath,',
  '  [int]$DesktopConnectionStallSeconds,[int]$ReuseOnlyServerProcessId,[string]$ReuseOnlyServerStartedAt)',
  '$data = @{ step = $RetryStep; port = $Port; pidPin = $ReuseOnlyServerProcessId; born = $ReuseOnlyServerStartedAt;',
  '  hidden = [bool]$NoDialogs; quiet = [bool]$NoSound; stall = $DesktopConnectionStallSeconds }',
  '[IO.File]::WriteAllText($ProgressPath,($data | ConvertTo-Json))',
 ].join('\r\n'));
 assert.equal(run([
  `$info=New-CodexDesktopRetryStartInfo (Get-Process -Id $PID).Path ${literal(directory)} 8798 1234 ${literal(born)} ${literal(observed)}`,
  '$child=[Diagnostics.Process]::Start($info); $child.WaitForExit(); $child.ExitCode',
 ].join('; ')), '0');
 assert.deepEqual(JSON.parse(fs.readFileSync(observed, 'utf8')),
  { step:'Desktop', port:8798, pidPin:1234, born, hidden:true, quiet:true, stall:0 });
 assert.equal(run(`$state=@{serverProcessId=1234;startedAt=${literal(born)}}; `
  + `Assert-CodexDesktopReuseIdentity $state 1234 ${literal(born)}; `
  + `try { Assert-CodexDesktopReuseIdentity $state 1234 '2026-11-29T04:00:00+09:00'; 'unexpected' } catch { 'rejected' }`), 'rejected');
});
test('a healthy cold startup is not failed just because thirty seconds elapsed',()=>{
 assert.equal(run('Get-CodexDesktopConnectionDecision -ServerAlive $true -DesktopAlive $true -Connected $false -Cancelled $false -ElapsedSeconds 120'),'pending');
 assert.equal(run('Get-CodexDesktopConnectionDecision -ServerAlive $true -DesktopAlive $true -Connected $true -Cancelled $false -ElapsedSeconds 120'),'ready');
});
test('default startup has no agent deadline; an explicit inactivity limit is honored',()=>{
 assert.equal(run('Get-CodexDesktopConnectionDecision -ServerAlive $true -DesktopAlive $true -ElapsedSeconds 86400'),'pending');
 assert.equal(run("try{Get-CodexDesktopConnectionDecision -ServerAlive $true -DesktopAlive $true -TimeoutSeconds 180 -ElapsedSeconds 180;'unexpected'}catch{'rejected'}"),'rejected');
});
test('only forward startup stages count; reconnect errors and unrelated hosts do not',()=>{
 const stages=JSON.parse(run("@((Get-CodexDesktopStartupLogStage -Line 'info [AppServerConnection] Starting app-server connection hostId=local transport=websocket'),(Get-CodexDesktopStartupLogStage -Line 'error [AppServerConnection] websocket_error hostId=local'),(Get-CodexDesktopStartupLogStage -Line 'info [AppServerConnection] Transport start success connectionId=1 hostId=local transport=websocket'),(Get-CodexDesktopStartupLogStage -Line 'info [AppServerConnection] Starting app-server connection hostId=durable transport=websocket'))|ConvertTo-Json"));
 assert.deepEqual(stages,[20,0,30,0]);
});
test('progress reader follows the current date and exact PID, advances once, and excludes stale/cloud events',()=>{
 const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'codex-progress-'));
 try{
  const created=new Date(Date.now()-1000), stamp=new Date().toISOString();
  const days=[`${created.getFullYear()}/${String(created.getMonth()+1).padStart(2,'0')}/${String(created.getDate()).padStart(2,'0')}`,created.toISOString().slice(0,10).replaceAll('-','/')];
  const dir=path.join(temporary,'Codex','Logs',days[0]);fs.mkdirSync(dir,{recursive:true});
  const log=path.join(dir,'codex-desktop-fixture-12345-t0-0.log');
  fs.writeFileSync(log,`2000-01-01T00:00:00Z info [AppServerConnection] app_server_connection.state_changed initialized=true next=connected hostId=local\n${stamp} info [AppServerConnection] Starting app-server connection hostId=local transport=websocket\n${stamp} info [AppServerConnection] initialize_handshake_result outcome=success hostId=durable transportKind=websocket\n`);
  const value=JSON.parse(run(`$env:LOCALAPPDATA=${literal(temporary)}; $roots=@([pscustomobject]@{ProcessId=12345;CreationDate=${literal(created.toISOString())}}); $offsets=@{}; $package=[pscustomobject]@{PackageFamilyName='fixture'}; $a=Read-CodexDesktopStartupProgress $roots $offsets $package; $b=Read-CodexDesktopStartupProgress $roots $offsets $package; [IO.File]::AppendAllText(${literal(log)},${literal(stamp+' info [AppServerConnection] Transport start success hostId=local transport=websocket\n')}); $c=Read-CodexDesktopStartupProgress $roots $offsets $package; @($a,$b,$c)|ConvertTo-Json`));
  assert.deepEqual(value,[20,0,30]);
 }finally{fs.rmSync(temporary,{recursive:true,force:true})}
});
test('exited processes, explicit cancellation and explicitly chosen deadlines fail closed',()=>{
 for(const args of ['-ServerAlive $false -DesktopAlive $true','-ServerAlive $true -DesktopAlive $false','-ServerAlive $true -DesktopAlive $true -Cancelled $true','-ServerAlive $true -DesktopAlive $true -TimeoutSeconds 30']){
  assert.equal(run(`try{Get-CodexDesktopConnectionDecision ${args} -ElapsedSeconds 120; 'unexpected'}catch{'rejected'}`),'rejected');
 }
 assert.equal(run("try{New-CodexDesktopStartInfo -DesktopExecutable 'C:\\fixture\\ChatGPT.exe' -WebSocketUrl 'ws://192.168.1.1:8798';'unexpected'}catch{'rejected'}"),'rejected');
});

test('startup requires both a WebSocket handshake and local initialization from the same Desktop process', () => {
 const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'codex-startup-handshake-'));
 try {
  const created=new Date(Date.now()-1000), stamp=new Date().toISOString();
  const day=[created.getFullYear(),String(created.getMonth()+1).padStart(2,'0'),String(created.getDate()).padStart(2,'0')].join('/');
  const dir=path.join(temporary,'Codex','Logs',day);
  fs.mkdirSync(dir,{recursive:true});
  const first=path.join(dir,'codex-desktop-fixture-101-t0-0.log');
  const other=path.join(dir,'codex-desktop-fixture-202-t0-0.log');
  const ws=stamp+' info [AppServerConnection] initialize_handshake_result outcome=success transportKind=websocket\n';
  const local=stamp+' info [AppServerConnection] app_server_connection.state_changed hostId=local initialized=true next=connected pendingClientRequests=0\n';
  fs.writeFileSync(first,ws);
  fs.writeFileSync(other,local);
  const result=JSON.parse(run([
   `$env:LOCALAPPDATA=${literal(temporary)}`,
   `$created=[DateTimeOffset]${literal(created.toISOString())}`,
   '$roots=@([pscustomobject]@{ProcessId=101;CreationDate=$created},[pscustomobject]@{ProcessId=202;CreationDate=$created})',
   "$package=[pscustomobject]@{PackageFamilyName='fixture'}; $offsets=@{}; $states=@{}",
   '$null=Read-CodexDesktopStartupProgress $roots $offsets $package -SharedHandshakeByDesktop $states',
   "$before=($states.Values -contains 'local-connected')",
   `[IO.File]::AppendAllText(${literal(first)},${literal(local)})`,
   '$null=Read-CodexDesktopStartupProgress $roots $offsets $package -SharedHandshakeByDesktop $states',
   "@($before,($states.Values -contains 'local-connected'))|ConvertTo-Json",
  ].join('; ')));
  assert.deepEqual(result,[false,true]);
 } finally {
  assert.equal(path.dirname(path.resolve(temporary)),path.resolve(os.tmpdir()));
  fs.rmSync(temporary,{recursive:true,force:true});
 }
});

test('Desktop readiness reads appended handshake lines even when the directory listing still reports the old size', () => {
 const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'codex-startup-stale-size-'));
 try {
  const created=new Date(Date.now()-1000), stamp=new Date().toISOString();
  const day=[created.getFullYear(),String(created.getMonth()+1).padStart(2,'0'),String(created.getDate()).padStart(2,'0')].join('/');
  const dir=path.join(temporary,'Codex','Logs',day);
  fs.mkdirSync(dir,{recursive:true});
  const log=path.join(dir,'codex-desktop-fixture-101-t0-0.log');
  const initial=stamp+' info [AppServerConnection] Starting app-server connection hostId=local transport=websocket\n';
  const ready=stamp+' info [AppServerConnection] initialize_handshake_result outcome=success transportKind=websocket\n'
    +stamp+' info [AppServerConnection] app_server_connection.state_changed hostId=local initialized=true next=connected pendingClientRequests=0\n';
  fs.writeFileSync(log,initial);
  const result=JSON.parse(run([
   `$env:LOCALAPPDATA=${literal(temporary)}`,
   `$roots=@([pscustomobject]@{ProcessId=101;CreationDate=[DateTimeOffset]${literal(created.toISOString())}})`,
   `$script:entry=[pscustomobject]@{FullName=${literal(log)};Length=${Buffer.byteLength(initial)}}`,
   'function Get-ChildItem { param($LiteralPath,[switch]$Force,[switch]$File,$Filter) $script:entry }',
   "$package=[pscustomobject]@{PackageFamilyName='fixture'}; $offsets=@{}; $states=@{}",
   '$before=Read-CodexDesktopStartupProgress $roots $offsets $package -SharedHandshakeByDesktop $states',
   `[IO.File]::AppendAllText(${literal(log)},${literal(ready)})`,
   '$after=Read-CodexDesktopStartupProgress $roots $offsets $package -SharedHandshakeByDesktop $states',
   '$again=Read-CodexDesktopStartupProgress $roots $offsets $package -SharedHandshakeByDesktop $states',
   "@{stages=@($before,$after,$again);ready=($states.Values -contains 'local-connected')}|ConvertTo-Json",
  ].join('; ')));
  assert.deepEqual(result,{stages:[20,50,0],ready:true});
 } finally {
  assert.equal(path.dirname(path.resolve(temporary)),path.resolve(os.tmpdir()));
  fs.rmSync(temporary,{recursive:true,force:true});
 }
});

test('Desktop accepts its app-server utility log without accepting unrelated, reused, or split-process handshakes', () => {
 const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'codex-utility-handshake-'));
 try {
  const created=new Date(Date.now()-3000), childStarted=new Date(created.getTime()+1000), stamp=new Date().toISOString();
  const day=[created.getFullYear(),String(created.getMonth()+1).padStart(2,'0'),String(created.getDate()).padStart(2,'0')].join('/');
  const dir=path.join(temporary,'Codex','Logs',day);fs.mkdirSync(dir,{recursive:true});
  const ws=stamp+' info [AppServerConnection] initialize_handshake_result outcome=success transportKind=websocket\n';
  const local=stamp+' info [AppServerConnection] app_server_connection.state_changed hostId=local initialized=true next=connected pendingClientRequests=0\n';
  const childLog=path.join(dir,'codex-desktop-fixture-303-t0-0.log');
  fs.writeFileSync(path.join(dir,'codex-desktop-fixture-101-t0-0.log'),ws);
  fs.writeFileSync(childLog,local);
  for(const pid of [505,606,707])fs.writeFileSync(path.join(dir,`codex-desktop-fixture-${pid}-t0-0.log`),ws+local);
  const result=JSON.parse(run([
   `$env:LOCALAPPDATA=${literal(temporary)}`,
   `$created=[DateTimeOffset]${literal(created.toISOString())}; $childStarted=[DateTimeOffset]${literal(childStarted.toISOString())}`,
   "$exe='C:\\fixture\\ChatGPT.exe'",
   "function Get-CimInstance { @([pscustomobject]@{ProcessId=303;ParentProcessId=101;CreationDate=$childStarted;ExecutablePath=$exe},[pscustomobject]@{ProcessId=505;ParentProcessId=999;CreationDate=$childStarted;ExecutablePath=$exe},[pscustomobject]@{ProcessId=606;ParentProcessId=101;CreationDate=$created.AddSeconds(-1);ExecutablePath=$exe},[pscustomobject]@{ProcessId=707;ParentProcessId=101;CreationDate=$childStarted;ExecutablePath='C:\\different\\ChatGPT.exe'}) }",
   '$roots=@([pscustomobject]@{ProcessId=101;CreationDate=$created}); $package=[pscustomobject]@{PackageFamilyName="fixture";DesktopExecutable=$exe}; $offsets=@{}; $states=@{}',
   '$null=Read-CodexDesktopStartupProgress $roots $offsets $package -SharedHandshakeByDesktop $states',
   "$before=($states.Values -contains 'local-connected')",
   `[IO.File]::AppendAllText(${literal(childLog)},${literal(ws+local)})`,
   '$null=Read-CodexDesktopStartupProgress $roots $offsets $package -SharedHandshakeByDesktop $states',
   `@($before,($states["101|$($created.UtcDateTime.Ticks)"] -eq 'local-connected'))|ConvertTo-Json`,
  ].join('; ')));
  assert.deepEqual(result,[false,true]);
 } finally {
  assert.equal(path.dirname(path.resolve(temporary)),path.resolve(os.tmpdir()));
  fs.rmSync(temporary,{recursive:true,force:true});
 }
});
