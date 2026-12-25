import assert from 'node:assert/strict';
import test from 'node:test';
import { assertValidDriver, checkDriverTurn } from 'dsh-hybrid-agent-loop/driver-v1';
import { driver } from 'dsh-test-text-driver';

test('packed driver v1 works without a DSH runtime or workspace loader', async () => {
  assertValidDriver(driver);
  assert.throws(() => assertValidDriver({ ...driver, capabilities: { forkAtTurn: true } }), /requires fork/);
  const events = await checkDriverTurn(driver, {
    cwd: process.cwd(), permission: 'default', planMode: false, prompt: 'standalone',
    attachments: [], env: {}, mcpServers: {}, signal: AbortSignal.timeout(5000),
  }, { emit() {}, request: async () => ({ kind: 'approval', allow: false }) });
  assert.deepEqual(events, [{ type: 'text_delta', text: 'Received: standalone' }]);
});
