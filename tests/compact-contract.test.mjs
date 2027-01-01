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

for (const ordered of [false, true]) {
  test('corrupt input blocks new writes but preserves received RPC (ordered=' + ordered + ')', async t => {
    const { spawnJsonLineProcess } = await import('../packages/dsh-external-agent-providers/src/runtime-kit.mjs');
    const proc = spawnJsonLineProcess({
      binary: process.execPath, args: ['-e', 'process.stdin.resume()'],
      orderedResponses: ordered ? ['resume'] : [], onMessage() {},
    });
    t.after(() => proc.stop());
    const done = assert.rejects(proc.done, { code: 'EXTERNAL_INVALID_JSON' });
    const write = t.mock.method(proc.child.stdin, 'write');
    const first = proc.rpc('resume');
    proc.child.stdout.emit('data', Buffer.from('{"id":1,"result":42}\n{\n'));
    assert.equal(await first, 42);
    const wrote = proc.writeLine({ method: 'turn/start' });
    await assert.rejects(proc.rpc('thread/compact/start'), { code: 'EXTERNAL_INVALID_JSON' });
    assert.equal(wrote, false);
    assert.equal(write.mock.callCount(), 1);
    await done;
  });
}
