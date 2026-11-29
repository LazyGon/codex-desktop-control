import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const launcherRoot = path.dirname(fileURLToPath(import.meta.url));

test('suite selection stops only the exact launcher, shared runtime, Desktop, and Bridge', context => {
  if (process.platform !== 'win32') { context.skip('Windows-only process contract.'); return; }
  const script = `
. '${path.join(launcherRoot, 'CodexSuiteProcesses.ps1').replaceAll("'", "''")}'
$root='C:\\control\\launcher'
$package=[pscustomobject]@{DesktopExecutable='C:\\package\\ChatGPT.exe';ServerExecutable='C:\\package\\codex.exe'}
$items=@(
 [pscustomobject]@{ProcessId=1;ExecutablePath='C:\\control\\launcher\\CodexSharedLauncher.exe';CommandLine='launcher'},
 [pscustomobject]@{ProcessId=2;ExecutablePath='C:\\package\\ChatGPT.exe';CommandLine='desktop'},
 [pscustomobject]@{ProcessId=3;ExecutablePath='C:\\package\\codex.exe';CommandLine='codex.exe app-server --listen ws://127.0.0.1:8798'},
 [pscustomobject]@{ProcessId=4;ExecutablePath='C:\\Windows\\pwsh.exe';CommandLine='pwsh -File C:\\control\\launcher\\Start-CodexShared.ps1 -RuntimeSupervisor'},
 [pscustomobject]@{ProcessId=5;ExecutablePath='C:\\control\\discord-bridge\\CodexDiscordRemoteHost.exe';CommandLine='host'},
 [pscustomobject]@{ProcessId=6;ExecutablePath='C:\\package\\codex.exe';CommandLine='codex exec --project other'},
 [pscustomobject]@{ProcessId=7;ExecutablePath='C:\\other\\CodexSharedLauncher.exe';CommandLine='other project'},
 [pscustomobject]@{ProcessId=8;ExecutablePath='C:\\Windows\\pwsh.exe';CommandLine='pwsh -File C:\\other\\Start-CodexShared.ps1'}
 [pscustomobject]@{ProcessId=9;ExecutablePath='C:\\Program Files\\WindowsApps\\OpenAI.Codex_old\\ChatGPT.exe';CommandLine='old desktop'},
 [pscustomobject]@{ProcessId=10;ExecutablePath='C:\\old-package\\codex.exe';CommandLine='codex.exe app-server --listen ws://127.0.0.1:8798'},
 [pscustomobject]@{ProcessId=11;ExecutablePath='C:\\other\\codex.exe';CommandLine='codex.exe app-server --listen ws://127.0.0.1:9999'},
 [pscustomobject]@{ProcessId=12;ExecutablePath='C:\\other\\ChatGPT.exe';CommandLine='unrelated app'}
)
@(Select-CodexSuiteProcesses -Processes $items -LauncherRoot $root -PackageInfo $package -ExcludeProcessIds @(2)).ProcessId | ConvertTo-Json -Compress
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output.trim()), [1, 3, 4, 5, 9, 10]);
});
