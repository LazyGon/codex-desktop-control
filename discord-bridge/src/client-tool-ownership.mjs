import { execFileSync } from 'node:child_process';

const READ_ONLY_CODEX_APP_TOOLS = new Set([
  'list_projects',
  'list_threads',
  'load_workspace_dependencies',
  'read_thread',
]);

export function requiresExclusiveClientToolOwner(namespace, tool) {
  return namespace === 'codex_app' && !READ_ONLY_CODEX_APP_TOOLS.has(tool);
}

function normalizedEndpoint(value) {
  try {
    const url = new URL(value);
    if (!['ws:', 'wss:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) return null;
    const host = url.hostname.toLocaleLowerCase('en-US') === 'localhost'
      ? '127.0.0.1'
      : url.hostname.toLocaleLowerCase('en-US');
    return `${url.protocol}//${host}:${url.port}${url.pathname.replace(/\/$/, '')}`;
  } catch {
    return null;
  }
}

export function processIsAlive(processId) {
  if (!Number.isSafeInteger(processId) || processId <= 0) return false;
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    return error?.code === 'EPERM' ? true : null;
  }
}

export function sharedServerAvailable(owner, generation = owner?.generation) {
  return Boolean(generation && owner?.generation === generation
    && (owner.state === 'present' || owner.state === 'absent'));
}

export function inspectDesktopClientOwner({
  appServerUrl,
  inspectConnections = inspectDesktopConnections,
}) {
  const activeEndpoint = normalizedEndpoint(appServerUrl);
  if (activeEndpoint !== 'ws://127.0.0.1:8798') {
    return { state: 'ambiguous', generation: null, reason: 'app-server-endpoint-mismatch' };
  }
  try {
    const connected = inspectConnections();
    return connected.length > 0
      ? { state: 'present', generation: activeEndpoint, reason: 'desktop-connected' }
      : { state: 'absent', generation: activeEndpoint, reason: 'desktop-not-connected' };
  } catch {
    return { state: 'ambiguous', generation: activeEndpoint, reason: 'desktop-connection-unavailable' };
  }
}

export function inspectDesktopConnections() {
  if (process.platform !== 'win32') return [];
  const script = [
    "$apps=@(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue)",
    "$ids=@($apps | ForEach-Object {[int]$_.Id})",
    "$connected=@(Get-NetTCPConnection -State Established -RemotePort 8798 -ErrorAction SilentlyContinue | Where-Object {$ids -contains [int]$_.OwningProcess} | ForEach-Object {[int]$_.OwningProcess} | Sort-Object -Unique)",
    '@($apps | Where-Object {$connected -contains [int]$_.Id} | ForEach-Object {[pscustomobject]@{pid=[int]$_.Id;startedAt=$_.StartTime.ToUniversalTime().ToString("o")}}) | ConvertTo-Json -Compress',
  ].join(';');
  const text = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true,
  }).trim();
  if (!text) return [];
  const value = JSON.parse(text.replace(/^\uFEFF/, ''));
  return (Array.isArray(value) ? value : [value]).filter((entry) => Number.isSafeInteger(entry?.pid));
}

export function clientToolRequestKey(generation, requestId) {
  return `${generation}|request:${String(requestId)}`;
}
