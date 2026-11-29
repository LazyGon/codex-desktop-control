import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import {
  CodexService,
  forEachConcurrent,
  subscriptionRestoreBindings,
  subscriptionRestoreNeedsFullItems,
  subscriptionRestoreThread,
  threadForSubscriptionRestore,
} from '../src/codex-service.mjs';
import { StateStore } from '../src/state-store.mjs';

test('subscription restore prioritizes recent active tasks and remains bounded across tasks', async () => {
  const ordered = subscriptionRestoreBindings([
    { threadId: 'idle', taskStatus: 'idle', updatedAt: '2026-08-24T12:00:00Z' },
    { threadId: 'active-old', taskStatus: 'active', updatedAt: '2026-08-24T10:00:00Z' },
    { threadId: 'archived', taskStatus: 'active', archived: true, updatedAt: '2026-08-24T13:00:00Z' },
    { threadId: 'hidden', taskStatus: 'active', hidden: true, updatedAt: '2026-08-24T14:00:00Z' },
    { threadId: 'active-new', taskStatus: 'active', updatedAt: '2026-08-24T11:00:00Z' },
  ]);
  assert.deepEqual(ordered.map((binding) => binding.threadId), [
    'active-new',
    'active-old',
    'idle',
  ]);

  let active = 0;
  let maximum = 0;
  await forEachConcurrent(ordered, 2, async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
  });
  assert.equal(maximum, 2);
});

test('subscription restore excludes completed history inherited from a fork source', () => {
  const inherited = { id: 'inherited', completedAt: 100 };
  const own = { id: 'own', startedAt: 200 };
  const thread = { id: 'forked-thread', turns: [inherited, own] };
  assert.deepEqual(threadForSubscriptionRestore({
    forkedFromThreadId: 'source-thread',
    forkedAtMs: 150_000,
  }, thread).turns, [own]);
  assert.equal(threadForSubscriptionRestore({}, thread), thread);
});

test('subscription restore normalizes newest-first paged turns to transcript order', () => {
  assert.deepEqual(subscriptionRestoreThread(
    { id: 'thread-1', status: { type: 'active' } },
    [{ id: 'newest' }, { id: 'oldest' }],
  ), {
    id: 'thread-1',
    status: { type: 'active' },
    turns: [{ id: 'oldest' }, { id: 'newest' }],
  });
});

test('live transcript hydration reads only two recent turns and metadata', async () => {
  const calls = [];
  const service = new CodexService({
    config: {},
    stateStore: {},
    discoverEndpoint: () => null,
    logDir: os.tmpdir(),
  });
  service.client = {
    connected: true,
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') {
        assert.equal(params.includeTurns, false);
        return { thread: { id: 'large-thread', path: 'session.jsonl', turns: [] } };
      }
      return params.cursor
        ? { data: [{ id: 'completed', status: 'completed', items: [] }], nextCursor: null }
        : { data: [{ id: 'active', status: 'inProgress', items: [] }], nextCursor: 'older-history' };
    },
  };
  assert.deepEqual((await service.readRecentThread('large-thread')).thread, {
    id: 'large-thread',
    path: 'session.jsonl',
    turns: [
      { id: 'completed', status: 'completed', items: [] },
      { id: 'active', status: 'inProgress', items: [] },
    ],
  });
  assert.deepEqual(calls, [
    { method: 'thread/read', params: { threadId: 'large-thread', includeTurns: false } },
    { method: 'thread/turns/list', params: {
      threadId: 'large-thread', limit: 1, sortDirection: 'desc', itemsView: 'full',
    } },
    { method: 'thread/turns/list', params: {
      threadId: 'large-thread', limit: 1, sortDirection: 'desc', itemsView: 'full', cursor: 'older-history',
    } },
  ]);
});

test('automatic history is capped while explicit date restoration pages to its cutoff', async () => {
  const calls = [];
  const service = new CodexService({
    config: {}, stateStore: {}, discoverEndpoint: () => null, logDir: os.tmpdir(),
  });
  const newest = Array.from({ length: 8 }, (_, index) => ({
    id: `turn-${8 - index}`,
    status: 'completed',
    completedAt: (8 - index) * 1_000,
    items: [],
  }));
  service.client = {
    connected: true,
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/read') {
        assert.equal(params.includeTurns, false);
        return { thread: { id: 'long-thread', turns: [] } };
      }
      const index = params.cursor ? Number(params.cursor) : 0;
      return {
        data: newest.slice(index, index + 1),
        nextCursor: index + 1 < newest.length ? String(index + 1) : null,
      };
    },
  };
  const automatic = await service.readThreadWindow('long-thread');
  assert.deepEqual(automatic.thread.turns.map((turn) => turn.id), [
    'turn-4', 'turn-5', 'turn-6', 'turn-7', 'turn-8',
  ]);
  assert.equal(automatic.truncated, true);
  assert.equal(calls.filter((call) => call.method === 'thread/turns/list').length, 5);

  calls.length = 0;
  const explicit = await service.readThreadWindow('long-thread', { maxTurns: null, sinceMs: 5_000_000 });
  assert.deepEqual(explicit.thread.turns.map((turn) => turn.id), [
    'turn-5', 'turn-6', 'turn-7', 'turn-8',
  ]);
  assert.equal(explicit.truncated, true);
  assert.equal(calls.filter((call) => call.method === 'thread/turns/list').length, 5);
});

test('long conversations mirror one newest turn automatically and short ones keep five', async () => {
  const service = new CodexService({
    config: {}, stateStore: {}, discoverEndpoint: () => null, logDir: os.tmpdir(),
  });
  const requested = [];
  let turnCount = 21;
  let nextCursor = null;
  service.recentTurns = async (threadId, options) => {
    assert.equal(threadId, 'thread-1');
    assert.deepEqual(options, { limit: 21, itemsView: 'notLoaded' });
    return { data: Array.from({ length: turnCount }, (_, index) => ({ id: String(index) })), nextCursor };
  };
  service.readThreadWindow = async (threadId, options) => {
    requested.push({ threadId, options });
    return { thread: { id: threadId, turns: [] } };
  };
  await service.readAutomaticTranscript('thread-1');
  turnCount = 20;
  await service.readAutomaticTranscript('thread-1');
  nextCursor = 'older';
  await service.readAutomaticTranscript('thread-1');
  assert.deepEqual(requested, [
    { threadId: 'thread-1', options: { maxTurns: 1 } },
    { threadId: 'thread-1', options: { maxTurns: 5 } },
    { threadId: 'thread-1', options: { maxTurns: 1 } },
  ]);
});

test('exact completion recovery reads one full page only after locating its turn', async () => {
  const calls = [];
  const service = new CodexService({
    config: {}, stateStore: {}, discoverEndpoint: () => null, logDir: os.tmpdir(),
  });
  service.client = {
    connected: true,
    async call(method, params) {
      calls.push(params);
      assert.equal(method, 'thread/turns/list');
      const index = params.cursor ? Number(params.cursor) : 0;
      return {
        data: [{ id: `turn-${index}`, status: 'completed', items: params.itemsView === 'full'
          ? [{ id: 'final' }] : [] }],
        nextCursor: index < 2 ? String(index + 1) : null,
      };
    },
  };
  assert.deepEqual(await service.readTurn('long-thread', 'turn-2'), {
    id: 'turn-2', status: 'completed', items: [{ id: 'final' }],
  });
  assert.deepEqual(calls.map((call) => call.itemsView), [
    'notLoaded', 'notLoaded', 'notLoaded', 'full',
  ]);
  assert.equal(calls.at(-1).cursor, '2');
  assert.equal(await service.readTurn('long-thread', 'absent'), null);
});

test('subscription restore hydrates items only for active or missed turns', () => {
  const completed = { turns: [{ id: 'completed', status: 'completed' }] };
  assert.equal(subscriptionRestoreNeedsFullItems({
    lastCompletedTurnId: 'completed',
    lastNotifiedCompletedTurnId: 'completed',
  }, completed), false);
  assert.equal(subscriptionRestoreNeedsFullItems({
    lastCompletedTurnId: 'older',
    lastNotifiedCompletedTurnId: 'completed',
  }, completed), true);
  assert.equal(subscriptionRestoreNeedsFullItems({
    lastCompletedTurnId: 'completed',
    lastNotifiedCompletedTurnId: 'older',
  }, completed), true);
  assert.equal(subscriptionRestoreNeedsFullItems({}, {
    turns: [{ id: 'active', status: 'inProgress' }],
  }), true);
});

test('CodexService restores subscriptions and forwards live notifications', async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-discord-service-'));
  const server = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `ws://127.0.0.1:${server.address().port}`;
  const stateStore = new StateStore(directory, '123456789012345');
  stateStore.setBinding('thread-1', {
    channelId: 'channel-1',
    watchLevel: 'normal',
    lastCompletedTurnId: 'old-turn',
    lastNotifiedCompletedTurnId: 'old-turn',
  });
  stateStore.setBinding('thread-current', {
    channelId: 'channel-current',
    watchLevel: 'normal',
    lastCompletedTurnId: 'current-turn',
    lastNotifiedCompletedTurnId: 'current-turn',
  });
  stateStore.setBinding('thread-archived', {
    channelId: 'channel-archived',
    archived: true,
  });
  stateStore.setBinding('thread-hidden', {
    channelId: null,
    hidden: true,
  });

  let peer;
  const resumedThreads = [];
  const listArchivedFilters = [];
  const listProjectFilters = [];
  const startedThreads = [];
  const namedThreads = [];
  const controlCalls = [];
  const goalSetCalls = [];
  const turnStarts = [];
  const turnSteers = [];
  const turnListCalls = [];
  let threadReadCalls = 0;
  let currentTurnId = 'current-turn';
  server.on('connection', (socket) => {
    peer = socket;
    socket.on('message', (data) => {
      const request = JSON.parse(data.toString());
      let result = {};
      if (request.method === 'initialize') result = { userAgent: 'mock' };
      if (request.method === 'thread/resume') {
        resumedThreads.push(request.params.threadId);
        result = {
          thread: {
            id: request.params.threadId,
            name: 'Mock task',
            cwd: 'C:/work',
            status: { type: 'idle' },
          },
        };
      }
      if (request.method === 'thread/start') {
        startedThreads.push(request.params);
        result = { thread: { id: 'thread-new', cwd: request.params.cwd, status: { type: 'idle' } } };
      }
      if (request.method === 'thread/name/set') {
        namedThreads.push(request.params);
        result = {};
      }
      if (request.method === 'thread/settings/update') {
        controlCalls.push([request.method, request.params]);
        result = {};
      }
      if (request.method === 'model/list') result = { data: [{ model: 'gpt-test' }], nextCursor: null };
      if (request.method === 'project/list') result = request.params.cursor === 'project-page-2'
        ? { data: [{ id: 'project-2' }], nextCursor: null }
        : { data: [{ id: 'project-1' }], nextCursor: 'project-page-2' };
      if (request.method === 'permissionProfile/list') result = { data: [{ id: ':workspace', allowed: true }], nextCursor: null };
      if (request.method === 'collaborationMode/list') result = { data: [{ name: 'Default', mode: 'default' }] };
      if (request.method === 'thread/goal/get') result = { goal: null };
      if (request.method === 'thread/goal/set') {
        goalSetCalls.push(request.params);
        result = { goal: { threadId: request.params.threadId, objective: request.params.objective ?? 'Ship it', status: request.params.status ?? 'active' } };
      }
      if (request.method === 'thread/goal/clear') result = { cleared: true };
      if (request.method === 'thread/compact/start') result = {};
      if (request.method === 'thread/fork') result = { thread: { id: 'thread-fork' } };
      if (request.method === 'review/start') result = { turn: { id: 'review-turn' }, reviewThreadId: request.params.threadId };
      if (request.method === 'thread/backgroundTerminals/list') result = { data: [{ processId: 'process-1' }], nextCursor: null };
      if (request.method === 'thread/backgroundTerminals/terminate') result = { terminated: true };
      if (request.method === 'thread/memoryMode/set') result = {};
      if (request.method === 'account/rateLimits/read') result = { rateLimits: { primary: null } };
      if (request.method === 'account/usage/read') result = { summary: { lifetimeTokens: 42 } };
      if (request.method === 'mcpServerStatus/list') result = { data: [{ name: 'mock-mcp' }], nextCursor: null };
      if (request.method === 'skills/list') result = { data: [{ cwd: 'C:/work', skills: [] }] };
      if (request.method === 'hooks/list') result = { data: [{ cwd: 'C:/work', hooks: [] }] };
      if (request.method === 'plugin/list') result = { marketplaces: [] };
      if (request.method === 'experimentalFeature/list') result = { data: [{ name: 'mock-feature' }], nextCursor: null };
      if (request.method === 'thread/read') {
        threadReadCalls += 1;
        result = {
          thread: {
            id: 'thread-1',
            name: 'Mock task',
            cwd: 'C:/work',
            status: { type: 'idle' },
            turns: [{
              id: 'new-turn',
              status: 'completed',
              items: [{ type: 'agentMessage', phase: 'final_answer', text: 'finished offline' }],
            }],
          },
        };
      }
      if (request.method === 'thread/list') {
        listArchivedFilters.push(request.params.archived);
        listProjectFilters.push(request.params.projectId ?? null);
        result = request.params.cursor === 'page-2'
          ? { data: [{ id: 'thread-2', cwd: 'C:/work' }], nextCursor: null }
          : { data: [{ id: 'thread-1', cwd: 'C:/work' }], nextCursor: 'page-2' };
      }
      if (request.method === 'thread/turns/list') {
        turnListCalls.push(request.params);
        const turnId = request.params.threadId === 'thread-current'
          ? currentTurnId
          : 'new-turn';
        result = request.params.itemsView === 'full'
          ? {
            data: [{
              id: turnId,
              status: 'completed',
              items: [
                { type: 'userMessage', id: 'user-outbox', clientId: 'outbox-request', content: [{ type: 'text', text: 'queued input' }] },
                { type: 'agentMessage', phase: 'final_answer', text: 'finished offline' },
              ],
            }],
            nextCursor: 'older-turns-not-loaded',
          }
          : {
            data: [{ id: turnId, status: 'completed', items: [] }],
            nextCursor: 'older-turns-not-loaded',
          };
      }
      if (request.method === 'turn/start') {
        turnStarts.push(request.params);
        result = { turn: { id: 'turn-started' } };
      }
      if (request.method === 'turn/steer') {
        turnSteers.push(request.params);
        result = { turnId: request.params.expectedTurnId };
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    });
  });

  const service = new CodexService({
    config: { autoStartSharedDesktop: false, taskListLimit: 20 },
    stateStore,
    discoverEndpoint: () => ({ url, source: 'test' }),
    inspectDesktopOwner: () => ({ state: 'present', generation: 'fixture' }),
    logDir: directory,
  });
  context.after(async () => {
    await service.stop();
    server.close();
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir())));
    fs.rmSync(resolved, { recursive: true, force: true });
  });

  const connectionStates = [];
  service.on('connectionState', (status) => connectionStates.push({
    state: status.state,
    restoring: service.subscriptionRestoreInProgress,
  }));
  const restoredPromise = new Promise((resolve) => service.once('subscriptionRestored', resolve));
  const subscriptionsReadyPromise = new Promise((resolve) => service.once('subscriptionsReady', resolve));
  service.start();
  const restored = await restoredPromise;
  const subscriptionsReady = await subscriptionsReadyPromise;
  assert.equal(restored.thread.id, 'thread-1');
  assert.equal(restored.runtime, null, 'a missed completion must not acquire a live thread subscription');
  assert.equal(restored.missedCompletion.turn.id, 'new-turn');
  assert.equal(restored.missedCompletion.finalText, 'finished offline');
  assert.equal(restored.missedCompletion.needsCompletionMessage, true);
  assert.equal(restored.missedCompletion.needsCompletionNotice, true);
  assert.deepEqual(subscriptionsReady, {
    total: 2,
    restored: 1,
    skipped: 1,
    failed: 0,
  });
  assert.deepEqual(connectionStates[0], { state: 'connecting', restoring: false });
  assert.deepEqual(connectionStates[1], { state: 'connected', restoring: true });
  assert.equal(service.subscriptionRestoreInProgress, false);

  const allThreads = await service.listAllThreads({ archived: true });
  assert.deepEqual(allThreads.map((thread) => thread.id), ['thread-1', 'thread-2']);
  assert.deepEqual(listArchivedFilters, [true, true]);
  assert.deepEqual(listProjectFilters, [null, null]);
  const projectThreads = await service.listAllThreads({ projectId: 'project-1' });
  assert.deepEqual(projectThreads.map((thread) => thread.id), ['thread-1', 'thread-2']);
  assert.deepEqual(listProjectFilters.slice(-2), ['project-1', 'project-1']);
  assert.deepEqual(await service.listAllProjects(), [{ id: 'project-1' }, { id: 'project-2' }]);
  assert.deepEqual(resumedThreads, []);
  assert.equal(threadReadCalls, 0);
  assert.deepEqual(turnListCalls.filter((call) => call.threadId === 'thread-1'), [{
    threadId: 'thread-1',
    limit: 2,
    sortDirection: 'desc',
    itemsView: 'notLoaded',
  }, {
    threadId: 'thread-1',
    limit: 2,
    sortDirection: 'desc',
    itemsView: 'full',
  }]);
  assert.deepEqual(turnListCalls.filter((call) => call.threadId === 'thread-current'), [{
    threadId: 'thread-current',
    limit: 2,
    sortDirection: 'desc',
    itemsView: 'notLoaded',
  }]);
  await service.recentTurns('thread-1', { limit: 1, itemsView: 'full', cursor: 'older-page' });
  assert.deepEqual(turnListCalls.at(-1), {
    threadId: 'thread-1',
    limit: 1,
    sortDirection: 'desc',
    itemsView: 'full',
    cursor: 'older-page',
  });

  currentTurnId = 'changed-turn';
  const changedRestored = new Promise((resolve) => {
    const listener = (event) => {
      if (event.binding.threadId !== 'thread-current') return;
      service.off('subscriptionRestored', listener);
      resolve(event);
    };
    service.on('subscriptionRestored', listener);
  });
  const changedOutcome = await service.restoreChangedSubscriptions();
  const changed = await changedRestored;
  assert.equal(changed.thread.id, 'thread-current');
  assert.equal(changed.runtime, null);
  assert.equal(changed.missedCompletion.turn.id, 'changed-turn');
  assert.deepEqual(changedOutcome, {
    total: 2,
    restored: 1,
    skipped: 1,
    failed: 0,
  });
  assert.deepEqual(resumedThreads, []);

  const started = await service.startThread('C:\\new-work');
  await service.setThreadName(started.thread.id, 'New work');
  assert.equal(started.thread.id, 'thread-new');
  assert.deepEqual(startedThreads, [{ cwd: 'C:\\new-work' }]);
  assert.deepEqual(namedThreads, [{ threadId: 'thread-new', name: 'New work' }]);

  await service.updateThreadSettings('thread-1', { model: 'gpt-test' });
  assert.deepEqual(await service.listModels(), [{ model: 'gpt-test' }]);
  assert.deepEqual(await service.listPermissionProfiles('C:/work'), [{ id: ':workspace', allowed: true }]);
  assert.deepEqual(await service.listCollaborationModes(), [{ name: 'Default', mode: 'default' }]);
  assert.deepEqual(await service.getGoal('thread-1'), { goal: null });
  assert.equal((await service.setGoal('thread-1', 'Ship it', 1000)).goal.objective, 'Ship it');
  assert.equal((await service.resumeGoal('thread-1')).goal.status, 'active');
  assert.deepEqual(goalSetCalls, [
    { threadId: 'thread-1', objective: 'Ship it', tokenBudget: 1000 },
    { threadId: 'thread-1', status: 'active' },
  ]);
  assert.equal((await service.clearGoal('thread-1')).cleared, true);
  await service.compactThread('thread-1');
  assert.equal((await service.forkThread('thread-1')).thread.id, 'thread-fork');
  assert.equal((await service.startReview('thread-1', { type: 'uncommittedChanges' })).turn.id, 'review-turn');
  assert.deepEqual(await service.listBackgroundTerminals('thread-1'), [{ processId: 'process-1' }]);
  assert.equal((await service.terminateBackgroundTerminal('thread-1', 'process-1')).terminated, true);
  await service.setMemoryMode('thread-1', 'enabled');
  assert.equal((await service.accountUsage()).summary.lifetimeTokens, 42);
  assert.deepEqual(await service.listMcpServers('thread-1'), [{ name: 'mock-mcp' }]);
  assert.equal((await service.listSkills(['C:/work'])).data[0].cwd, 'C:/work');
  assert.equal((await service.listHooks(['C:/work'])).data[0].cwd, 'C:/work');
  assert.deepEqual((await service.listPlugins()).marketplaces, []);
  assert.deepEqual(await service.listExperimentalFeatures('thread-1'), [{ name: 'mock-feature' }]);
  assert.deepEqual(controlCalls, [[
    'thread/settings/update',
    { threadId: 'thread-1', model: 'gpt-test' },
  ]]);

  const sent = await service.send('thread-1', 'start input', [
    {
      kind: 'localImage',
      name: 'screen.png',
      path: 'C:\\runtime\\screen.png',
      size: 120,
      contentType: 'image/png',
    },
    {
      kind: 'file',
      name: 'report.pdf',
      path: 'C:\\runtime\\report.pdf',
      size: 456,
      contentType: 'application/pdf',
    },
  ], 'client-start');
  const steered = await service.steer(
    'thread-1',
    'steer input',
    [{
      kind: 'file',
      name: 'source.zip',
      path: 'C:\\runtime\\source.zip',
      size: 789,
      contentType: 'application/zip',
    }],
    'client-steer',
    { id: 'turn-active' },
  );
  assert.equal(sent.turnId, 'turn-started');
  assert.equal(steered.turnId, 'turn-active');
  assert.deepEqual(turnStarts, [{
    threadId: 'thread-1',
    input: [
      {
        type: 'text',
        text: 'start input\n\n# Files mentioned by the user:\n- [report.pdf](<C:/runtime/report.pdf>) (application/pdf, 456 bytes)',
      },
      { type: 'localImage', path: 'C:\\runtime\\screen.png' },
    ],
    clientUserMessageId: 'client-start',
  }]);
  assert.deepEqual(turnSteers, [{
    threadId: 'thread-1',
    expectedTurnId: 'turn-active',
    input: [{
      type: 'text',
      text: 'steer input\n\n# Files mentioned by the user:\n- [source.zip](<C:/runtime/source.zip>) (application/zip, 789 bytes)',
    }],
    clientUserMessageId: 'client-steer',
  }]);

  const preparedTarget = await service.prepareDelivery('thread-1');
  assert.deepEqual(preparedTarget, { mode: 'send', expectedTurnId: null });
  const preparedResult = await service.executePreparedDelivery(
    'thread-1',
    'queued input',
    null,
    'outbox-request',
    preparedTarget,
  );
  assert.deepEqual(
    { mode: preparedResult.mode, turnId: preparedResult.turnId },
    { mode: 'send', turnId: 'turn-started' },
  );
  assert.deepEqual(turnStarts.at(-1), {
    threadId: 'thread-1',
    input: [{ type: 'text', text: 'queued input' }],
    clientUserMessageId: 'outbox-request',
  });
  assert.deepEqual(await service.findDeliveryReceipt('thread-1', 'outbox-request'), {
    threadId: 'thread-1',
    turnId: 'new-turn',
    itemId: 'user-outbox',
  });

  const notificationPromise = new Promise((resolve) => service.once('notification', resolve));
  peer.send(JSON.stringify({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'live-turn' } } }));
  const notification = await notificationPromise;
  assert.equal(notification.params.turn.id, 'live-turn');

  const deltaPromise = new Promise((resolve) => service.once('notification', resolve));
  peer.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'live-turn', itemId: 'message-1', delta: 'secret body' },
  }));
  await deltaPromise;
  const completedPromise = new Promise((resolve) => service.once('notification', resolve));
  peer.send(JSON.stringify({
    jsonrpc: '2.0',
    method: 'turn/completed',
    params: { threadId: 'thread-1', turn: { id: 'live-turn', status: 'completed', items: [] } },
  }));
  await completedPromise;

  const codexLog = fs.readdirSync(directory).find((name) => /^codex-\d+\.jsonl$/.test(name));
  const logText = fs.readFileSync(path.join(directory, codexLog), 'utf8');
  assert.doesNotMatch(logText, /item\/agentMessage\/delta/);
  assert.match(logText, /turn\/completed/);
});

test('complete discovery pages canonical metadata without rollout repair or history ranking', async () => {
  const service = new CodexService({ config: {}, stateStore: {}, logDir: os.tmpdir() });
  service.client = {
    connected: true,
    call: async (method, params) => {
      if (params.sortKey === 'recency_at') throw new Error('History ranking unavailable');
      if (!params.useStateDbOnly) throw new Error('Rollout repair unavailable');
      assert.equal(method, 'thread/list');
      assert.equal(params.archived, true);
      assert.equal(params.projectId, 'project-contract');
      assert.equal(params.searchTerm, 'needle');
      return params.cursor === 'older'
        ? { data: [{ id: 'older-task', updatedAt: 1 }], nextCursor: null }
        : { data: [{ id: 'new-task', updatedAt: 2 }], nextCursor: 'older' };
    },
  };
  assert.deepEqual(await service.listAllThreads({
    archived: true, projectId: 'project-contract', search: 'needle',
  }), [{ id: 'new-task', updatedAt: 2 }, { id: 'older-task', updatedAt: 1 }]);
});

test('Bridge waits for a verified live Desktop connection before connecting or resuming work', async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-service-desktop-ready-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}`;
  let owner = { state: 'ambiguous', generation: url, reason: 'desktop-connection-unverified' };
  let connections = 0;
  const calls = [];
  server.on('connection', (socket) => {
    const connection = ++connections;
    socket.on('message', (data) => {
      const request = JSON.parse(data.toString());
      if (request.id == null) return;
      calls.push([connection, request.method]);
      let result = {};
      if (request.method === 'thread/turns/list') {
        result = { data: [{ id: 'active-turn', status: 'inProgress', items: [] }] };
      }
      if (request.method === 'thread/read') {
        assert.equal(request.params.includeTurns, false);
        result = { thread: { id: request.params.threadId, status: { type: 'notLoaded' } } };
      }
      if (request.method === 'thread/resume') {
        result = { thread: { id: request.params.threadId, status: { type: 'active' } } };
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    });
  });
  const service = new CodexService({
    config: { autoStartSharedDesktop: false },
    stateStore: { bindings: () => [{ threadId: 'active-thread' }], projectCategories: () => [] },
    discoverEndpoint: () => ({ url, source: 'test' }),
    inspectDesktopOwner: () => owner,
    logDir: directory,
  });
  context.mock.method(service, 'browserInitializationGeneration', () => (
    owner.state === 'present' ? owner.generation : null
  ));
  context.after(async () => {
    await service.stop();
    await new Promise((resolve) => server.close(resolve));
    const target = path.resolve(directory);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    fs.rmSync(target, { recursive: true, force: true });
  });
  const waiting = once(service, 'connectionState');
  const restored = once(service, 'subscriptionsReady');
  service.start();
  const [pending] = await waiting;
  assert.equal(pending.state, 'waiting');
  assert.equal(pending.desktopWaitReason, 'desktop-connection-unverified');
  assert.equal(service.connected, false);
  assert.equal(connections, 0);

  owner = { state: 'present', generation: url };
  const [outcome] = await restored;
  const firstConnectionMethods = calls.filter(([connection]) => connection === 1).map(([, method]) => method);
  assert.ok(firstConnectionMethods.includes('thread/read'));
  assert.ok(!firstConnectionMethods.includes('thread/resume'));
  assert.equal(outcome.restored, 0);
  assert.equal(service.status().desktopWaitReason, null);
});

test('CodexService fallback starts the shared launcher without interactive dialogs', async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-service-launcher-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const launcherPath = path.join(directory, 'CodexSharedLauncher.exe');
  fs.writeFileSync(launcherPath, 'fixture');

  let spawned;
  let spawnCount = 0;
  const service = new CodexService({
    config: { autoStartSharedDesktop: true, sharedLauncherPath: launcherPath, taskListLimit: 20 },
    stateStore: { bindings: () => [], projectCategories: () => [] },
    discoverEndpoint: () => ({ url: 'ws://127.0.0.1:1', source: 'test' }),
    inspectDesktopOwner: () => ({ state: 'absent', generation: 'ws://127.0.0.1:1' }),
    logDir: directory,
    spawnProcess: (file, args, options) => {
      spawnCount += 1;
      spawned = { file, args, options, unrefCalled: false };
      return {
        pid: 12345,
        unref() { spawned.unrefCalled = true; },
      };
    },
  });
  context.after(() => service.stop());
  const launcherStarted = new Promise((resolve) => service.once('launcherStarted', resolve));
  service.start();

  const event = await launcherStarted;
  assert.equal(event.launcherPath, launcherPath);
  assert.equal(spawned.file, launcherPath);
  assert.deepEqual(spawned.args, ['--no-dialogs']);
  assert.equal(spawned.options.detached, true);
  assert.equal(spawned.options.windowsHide, true);
  assert.equal(spawned.unrefCalled, true);
  await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), 10000);
    let waits = 0;
    service.on('connectionState', (state) => {
      if (state.state === 'waiting' && ++waits >= 2) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  assert.ok(service.connectionAttempt >= 2, 'The service must attempt another connection.');
  assert.equal(spawnCount, 1, 'A reconnect must not relaunch the launcher.');
});

test('a logon-managed Bridge reconnect never starts a second launcher', async (context) => {
  const previous = process.env.CODEX_SHARED_STARTUP_MANAGED;
  process.env.CODEX_SHARED_STARTUP_MANAGED = '1';
  context.after(() => {
    if (previous === undefined) delete process.env.CODEX_SHARED_STARTUP_MANAGED;
    else process.env.CODEX_SHARED_STARTUP_MANAGED = previous;
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-service-managed-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const launcherPath = path.join(directory, 'CodexSharedLauncher.exe');
  fs.writeFileSync(launcherPath, 'fixture');
  let spawnCount = 0;
  const service = new CodexService({
    config: { autoStartSharedDesktop: true, sharedLauncherPath: launcherPath },
    stateStore: { bindings: () => [], projectCategories: () => [] },
    discoverEndpoint: () => ({ url: 'ws://127.0.0.1:1', source: 'test' }),
    inspectDesktopOwner: () => ({ state: 'absent', generation: 'ws://127.0.0.1:1' }),
    logDir: directory,
    spawnProcess: () => { spawnCount += 1; return { pid: 12345, unref() {} }; },
  });
  context.after(() => service.stop());
  const waiting = new Promise((resolve) => {
    service.on('connectionState', (state) => { if (state.state === 'waiting') resolve(); });
  });
  service.start();
  await waiting;
  assert.equal(spawnCount, 0);
});
