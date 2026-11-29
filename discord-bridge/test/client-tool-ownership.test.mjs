import test from 'node:test';
import assert from 'node:assert/strict';
import { clientToolRequestKey, inspectDesktopClientOwner, requiresExclusiveClientToolOwner } from '../src/client-tool-ownership.mjs';

test('only known read-only codex_app tools can run without an exclusive owner', () => {
  for (const tool of ['list_projects', 'list_threads', 'load_workspace_dependencies', 'read_thread']) {
    assert.equal(requiresExclusiveClientToolOwner('codex_app', tool), false);
  }
  for (const tool of ['automation_update', 'send_message_to_thread', 'set_thread_archived', 'create_thread']) {
    assert.equal(requiresExclusiveClientToolOwner('codex_app', tool), true);
  }
});

test('Desktop ownership comes from current fixed-endpoint connections', () => {
  const present = inspectDesktopClientOwner({ appServerUrl: 'ws://127.0.0.1:8798',
    inspectConnections: () => [{ pid: 200, startedAt: '2026-11-29T00:00:00Z' }] });
  assert.deepEqual(present, { state: 'present', generation: 'ws://127.0.0.1:8798', reason: 'desktop-connected' });
  const absent = inspectDesktopClientOwner({ appServerUrl: 'ws://127.0.0.1:8798', inspectConnections: () => [] });
  assert.deepEqual(absent, { state: 'absent', generation: 'ws://127.0.0.1:8798', reason: 'desktop-not-connected' });
  const unavailable = inspectDesktopClientOwner({ appServerUrl: 'ws://127.0.0.1:8798',
    inspectConnections: () => { throw new Error('denied'); } });
  assert.equal(unavailable.state, 'ambiguous');
});

test('Desktop ownership rejects any endpoint other than fixed 8798', () => {
  for (const endpoint of ['ws://127.0.0.1:9999', 'ws://remote.example:8798', 'http://127.0.0.1:8798']) {
    assert.deepEqual(inspectDesktopClientOwner({ appServerUrl: endpoint, inspectConnections: () => [] }), {
      state: 'ambiguous', generation: null, reason: 'app-server-endpoint-mismatch',
    });
  }
});

test('client tool request key includes endpoint generation and request identity', () => {
  assert.equal(clientToolRequestKey('ws://127.0.0.1:8798', 42), 'ws://127.0.0.1:8798|request:42');
});
