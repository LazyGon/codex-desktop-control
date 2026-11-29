import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { routeCodexArguments } from './codex-routing.mjs';

const controlDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.dirname(controlDir);
export const sharedRuntimeDataRoot = path.join(rootDir, 'launcher', 'state');
export const readyTimeoutMilliseconds = 300_000;

export function validateLoopbackEndpoint(value) {
  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error(`Invalid shared app-server URL: ${value}`);
  }

  const port = Number.parseInt(endpoint.port, 10);
  if (
    endpoint.protocol !== 'ws:'
    || endpoint.hostname !== '127.0.0.1'
    || !Number.isInteger(port)
    || port < 1024
    || port > 65535
    || endpoint.username
    || endpoint.password
    || endpoint.search
    || endpoint.hash
    || (endpoint.pathname !== '' && endpoint.pathname !== '/')
  ) {
    throw new Error(`Refusing non-loopback shared app-server endpoint: ${value}`);
  }

  return `ws://127.0.0.1:${port}`;
}

function readyUrl(websocketUrl) {
  const url = new URL(websocketUrl);
  url.protocol = 'http:';
  url.pathname = '/readyz';
  return url.toString();
}

function discoverSharedServerExecutable() {
  if (process.platform !== 'win32') return 'codex';
  const script = [
    "$listeners=@(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort 8798 -ErrorAction Stop)",
    "if($listeners.Count -ne 1){throw 'Expected one shared app-server listener.'}",
    "$owner=Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$listeners[0].OwningProcess)",
    "if(-not $owner -or [IO.Path]::GetFileName([string]$owner.ExecutablePath) -ine 'codex.exe' -or [string]$owner.CommandLine -notmatch '(?i)\\bapp-server\\b'){throw 'Port 8798 is not owned by Codex app-server.'}",
    '[Console]::Out.Write([string]$owner.ExecutablePath)',
  ].join(';');
  return spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true,
  }).stdout.trim();
}


export async function validateSharedRuntime({
  fetchImplementation = globalThis.fetch,
  timeoutMilliseconds = readyTimeoutMilliseconds,
  discoverServerExecutable = discoverSharedServerExecutable,
} = {}) {
  const endpoint = 'ws://127.0.0.1:8798';
  const response = await fetchImplementation(readyUrl(endpoint), {
    signal: AbortSignal.timeout(timeoutMilliseconds ?? 10_000),
  });
  if (response.status !== 200) {
    throw new Error(`Shared app-server readiness returned HTTP ${response.status}.`);
  }

  const serverExecutable = discoverServerExecutable();
  if (!serverExecutable) throw new Error('The live shared app-server executable could not be identified.');
  return {
    endpoint,
    serverProcessId: null,
    serverExecutable,
    serverSha256: null,
    packageVersion: null,
  };
}

export function buildRemoteArguments(values) {
  const route = routeCodexArguments(values);
  if (route.subcommand) {
    throw new Error(
      `codex-shared is an interactive TUI entry point; subcommand ${route.subcommand} is not allowed.`,
    );
  }
  for (const value of values) {
    if (
      value === '--remote'
      || value.startsWith('--remote=')
      || value === '--remote-auth-token-env'
      || value.startsWith('--remote-auth-token-env=')
    ) {
      throw new Error('The shared CLI owns the remote endpoint; remote override options are not allowed.');
    }
  }
  return values;
}

async function main() {
  const values = process.argv.slice(2);
  const checkOnly = values.length === 1 && values[0] === '--check';
  const codexArguments = checkOnly ? [] : buildRemoteArguments(values);
  const runtime = await validateSharedRuntime();

  if (checkOnly) {
    process.stdout.write(`${JSON.stringify({
      ready: true,
      mode: 'remote-tui',
      endpoint: runtime.endpoint,
      serverProcessId: runtime.serverProcessId,
      serverExecutable: runtime.serverExecutable,
      packageVersion: runtime.packageVersion,
    }, null, 2)}\n`);
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      'The shared Codex CLI requires an interactive terminal. '
      + 'Use Codex Desktop, Discord Remote UI, or codex-shared --check in a non-TTY environment.',
    );
  }

  const result = spawnSync(runtime.serverExecutable, [
    '--remote',
    runtime.endpoint,
    ...codexArguments,
  ], {
    stdio: 'inherit',
    windowsHide: false,
  });

  if (result.error) throw result.error;
  if (result.signal) {
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(error => {
    process.stderr.write(`codex-shared: ${error.message}\n`);
    process.exitCode = 1;
  });
}
