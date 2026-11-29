import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRemoteArguments, validateLoopbackEndpoint, validateSharedRuntime } from './codex-shared.mjs';

test('shared CLI accepts only the fixed launcher loopback endpoint', () => {
  assert.equal(validateLoopbackEndpoint('ws://127.0.0.1:8798'), 'ws://127.0.0.1:8798');
  for (const endpoint of ['ws://0.0.0.0:8798', 'wss://127.0.0.1:8798', 'ws://127.0.0.1:8798/other']) {
    assert.throws(() => validateLoopbackEndpoint(endpoint), /non-loopback/);
  }
});

test('shared CLI checks only the fixed ready endpoint', async () => {
  const requested = [];
  const runtime = await validateSharedRuntime({ fetchImplementation: async (url) => {
    requested.push(url); return { status: 200 };
  }, timeoutMilliseconds: 100, discoverServerExecutable: () => 'C:/package/codex.exe' });
  assert.equal(runtime.endpoint, 'ws://127.0.0.1:8798');
  assert.equal(runtime.serverExecutable, 'C:/package/codex.exe');
  assert.deepEqual(requested, ['http://127.0.0.1:8798/readyz']);
});

test('shared CLI reports fixed endpoint readiness failure', async () => {
  await assert.rejects(validateSharedRuntime({
    fetchImplementation: async () => ({ status: 503 }), timeoutMilliseconds: 100,
    discoverServerExecutable: () => 'C:/package/codex.exe',
  }), /HTTP 503/);
});

test('shared CLI owns the remote endpoint', () => {
  assert.deepEqual(buildRemoteArguments(['--no-alt-screen', 'continue this task']), ['--no-alt-screen', 'continue this task']);
  assert.throws(() => buildRemoteArguments(['--remote', 'ws://127.0.0.1:9000']), /not allowed/);
  assert.throws(() => buildRemoteArguments(['--remote=wss://example.com']), /not allowed/);
  assert.throws(() => buildRemoteArguments(['--remote-auth-token-env=TOKEN']), /not allowed/);
});
