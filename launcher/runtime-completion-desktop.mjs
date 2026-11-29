import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sharedRuntimeDataRoot, validateLoopbackEndpoint } from '../control/codex-shared.mjs';
import { APP_SERVER_OPERATION_TIMEOUT_MS } from '../discord-bridge/src/app-server-client.mjs';
import { inspectDesktopClientOwner, inspectDesktopConnections } from '../discord-bridge/src/client-tool-ownership.mjs';
import { DesktopFirst } from '../discord-bridge/src/desktop-first.mjs';
import { DesktopNavigation } from '../discord-bridge/src/desktop-navigation.mjs';

export function createRuntimeCompletionRoute(client, { endpoint, expectedServerPid, requestId,
  stateRoot = sharedRuntimeDataRoot, localAppData = process.env.LOCALAPPDATA,
  inspectConnections = inspectDesktopConnections }) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId)) {
    throw new Error('A valid refresh request ID is required.');
  }
  const canonicalEndpoint = validateLoopbackEndpoint(endpoint);
  const readRuntime = () => {
    const owner = inspectDesktopClientOwner({ appServerUrl: canonicalEndpoint, inspectConnections });
    const connections = inspectConnections();
    const generation = canonicalEndpoint;
    if (owner.state !== 'present' || owner.generation !== generation || connections.length === 0) {
      throw new Error('The verified shared Desktop changed before completion delivery.');
    }
    return { connections, generation };
  };
  const initialGeneration = readRuntime().generation;
  const observeLoadedSince = Date.now();
  const verifyRuntime = () => {
    const current = readRuntime();
    if (current.generation !== initialGeneration) {
      throw new Error('The verified shared Desktop changed before completion delivery.');
    }
    return current;
  };
  const boundedClient = { call: (method, params) => client.call(method, params, APP_SERVER_OPERATION_TIMEOUT_MS) };
  // An unavailable catalog has not issued a navigation. Retry with a fresh
  // context only after DesktopNavigation has confirmed release of the old one.
  const navigation = new DesktopNavigation({ retryDelayMs: 5_000 });
  let navigationUnavailable = false;
  const coordinator = new DesktopFirst({
    directory: path.join(stateRoot, 'runtime-handoffs', requestId, 'completion-desktop'),
    runtime: () => {
      if (!localAppData) throw new Error('The shared Desktop log location is unavailable.');
      const { connections, generation } = verifyRuntime();
      return {
        generation, startedAt: connections.map((entry) => entry.startedAt).sort()[0],
        desktopPids: connections.map((entry) => entry.pid),
        logRoots: [
          path.join(localAppData, 'Codex', 'Logs'),
          path.join(localAppData, 'Packages', 'OpenAI.Codex_2p2nqsd0c76g0', 'LocalCache', 'Local', 'Codex', 'Logs'),
        ],
      };
    },
    readThread: async (threadId) => (await boundedClient.call('thread/read', { threadId, includeTurns: false })).thread,
    prepareNavigation: () => navigation.prepare(boundedClient),
    log: (event) => { if (event === 'desktop-first-api-unavailable') navigationUnavailable = true; },
  });

  return { verifyRuntime, prepareDesktopThread: async (threadId) => {
    const deadline = performance.now() + APP_SERVER_OPERATION_TIMEOUT_MS;
    while (performance.now() < deadline) {
      const outcome = await coordinator.prepare(threadId, { observeLoadedSince });
      if (outcome === 'ready') return;
      if (outcome === 'unconfirmed' || outcome === 'disabled' || navigationUnavailable) {
        throw new Error('Desktop could not be confirmed as the completion task loader. No completion was sent.');
      }
      // An unknown navigation remains claimed. Read its evidence until the
      // ordinary AppServer operation budget expires; never resend it.
      await delay(500);
    }
    throw new Error('Timed out waiting for the completion task to load in Desktop. No completion was sent.');
  } };
}
