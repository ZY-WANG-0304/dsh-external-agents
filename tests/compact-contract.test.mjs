import assert from 'node:assert/strict';
import test from 'node:test';
import { assertValidDriver } from '../packages/dsh-hybrid-agent-loop/src/driver-v1.mjs';

const driver = {
  contractVersion: 1,
  id: 'fixture',
  provider: { id: 'example', displayName: 'Example' },
  startTurn() { assert.fail('registration must not start a turn'); },
};

test('compact: legacy drivers and opt-in drivers need no capability flags', () => {
  assertValidDriver(driver);
  assertValidDriver({ ...driver, async compact() { return { outcome: 'completed' }; } });
});

test('compact: registration rejects a non-callable method even without capabilities', () => {
  for (const compact of [true, null, {}]) {
    assert.throws(() => assertValidDriver({ ...driver, compact }), /driver\.compact/);
  }
});
