import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverEndpoint } from '../src/config.mjs';

test('bridge uses the fixed loopback endpoint without launcher state', () => {
  assert.deepEqual(discoverEndpoint({}), { url: 'ws://127.0.0.1:8798', source: 'fixed' });
  assert.deepEqual(discoverEndpoint({ appServerUrl: 'ws://127.0.0.1:9999' }),
    { url: 'ws://127.0.0.1:8798', source: 'fixed' });
});
