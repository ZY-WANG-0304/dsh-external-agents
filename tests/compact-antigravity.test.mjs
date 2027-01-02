import test from 'node:test';
import { ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAntigravityDriver } from '../packages/dsh-external-agent-providers/src/drivers/antigravity.mjs';

const warning = '\n⚠ agent executor error: generating and executing: serializing trajectory: no messages fit within the context token budget\n';

function fixture(t, scenario) {
  const cwd = mkdtempSync(join(tmpdir(), 'compact-agy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binaryPath = join(cwd, 'agy');
  writeFileSync(binaryPath, `#!/usr/bin/env node
const scenario = ${JSON.stringify(scenario)};
const warning = ${JSON.stringify(warning)};
const send = msg => console.log(JSON.stringify({jsonrpc:'2.0', ...msg}));
const update = (update, sessionId='target') => send({method:'session/update',params:{sessionId,update}});
const chunk = (text, sessionId) => update({sessionUpdate:'agent_message_chunk',messageId:'step-1',content:{type:'text',text}},sessionId);
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  require('node:fs').appendFileSync('requests',line+'\\n');
  const {method,id} = JSON.parse(line);
  if (method==='initialize') return send({id,result:{agentCapabilities:{loadSession:true,sessionCapabilities:{fork:{}}}}});
  if (scenario==='batch') {
    if (method==='session/prompt') {
      chunk('new1'); chunk('new2');
      return send({id,result:{stopReason:'end_turn'}});
    }
    chunk('old1'); chunk('old2');
    return send({id,result:{sessionId:'target'}});
  }
  if (method==='session/load') {
    chunk(warning);
    send({id,result:{sessionId:'target'}});
    const commands = {sessionUpdate:'available_commands_update',availableCommands:[{name:'compact'}]};
    update(commands,'foreign');
    setTimeout(()=>update(scenario==='missing'?{...commands,availableCommands:[]}:commands),10);
    return;
  }
  if (method!=='session/prompt') return send({id,error:{code:-1,message:'unexpected'}});
  if (scenario==='timeout' || scenario==='cancel') return;
  if (scenario==='pipe' || scenario==='errorPipe') {
    if (scenario==='errorPipe') update({sessionUpdate:'error',error:{message:'native failure'}});
    return send({method:'test/drop'});
  }
  if (scenario==='broken') return process.stdout.end(JSON.stringify({method:'session/update',params:{sessionId:'target',update:{sessionUpdate:'error',error:{message:'denied'}}}})+'\\n{\\n');
  if (scenario==='errorCancel') {
    update({sessionUpdate:'error',error:{message:'denied'}});
    return send({id,result:{stopReason:'cancelled'}});
  }
  if (scenario==='truncated') return process.stdout.end('{');
  if (scenario==='disconnect') return process.exit();
  if (scenario==='rpc') return send({id,error:{code:-1,message:'rejected'}});
  if (scenario==='error') update({sessionUpdate:'error',error:{message:'native failure'}});
  if (scenario==='budgetDisconnect' || scenario==='budget' || scenario==='quote') {
    if (scenario==='quote') chunk('Example:');
    chunk(warning.slice(0,36));
    chunk(warning.slice(36));
    if (scenario==='budgetDisconnect') return process.exit();
  }
  if (scenario==='auto') {
    for (const used of [27000,2000]) {
      update({sessionUpdate:'usage_update',size:52000,used});
      update({sessionUpdate:'tool_call',toolCallId:String(used),title:'read',status:'completed'});
    }
    chunk('done');
  } else chunk(warning,'foreign');
  send({id,result:{stopReason:'end_turn'}});
});
`, { mode: 0o755 });
  const driver = createAntigravityDriver({ binaryPath });
  const controller = new AbortController();
  const input = { signal:controller.signal, cwd, operationId: 'op', externalSessionId: 'target', permission: 'full', prompt:'task' };
  const events = [];
  const sink = { emit(event) {
    events.push(event);
    if (event.activity?.activityStatus === 'running' && ['timeout','cancel'].includes(scenario)) {
      setImmediate(() => controller.abort(new DOMException('stop', scenario === 'timeout' ? 'TimeoutError' : 'AbortError')));
    }
  } };
  return {
    events, cwd, abort: () => controller.abort(),
    run: () => driver.compact(input, sink),
    turn: (overrides = {}) => driver.startTurn({ ...input, ...overrides }, sink).done,
    requests: () => readFileSync(join(cwd, 'requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
  };
}

test('AGY requires the loaded session to advertise compact', async t => {
  const f = fixture(t, 'missing');
  await assert.rejects(f.run(), /compact/i);
  assert.deepEqual(f.requests().map(r => r.method), ['initialize','session/load']);
});

for (const scenario of ['empty','quote','disconnect','truncated']) {
  test('AGY sends an isolated command and leaves outcome unconfirmed on ' + scenario, async t => {
    const f = fixture(t, scenario);
    assert.deepEqual(await f.run(), { outcome:'unconfirmed' });
    const requests = f.requests();
    assert.deepEqual(requests.map(r => r.method), ['initialize','session/load','session/prompt']);
    assert.deepEqual(requests[1].params, { sessionId:'target', cwd:f.cwd, mcpServers:[] });
    assert.deepEqual(requests[2].params, { sessionId:'target', prompt:[{ type:'text', text:'/compact' }] });
    assert.deepEqual(f.events.map(e => [e.type,e.activity.kind,e.activity.id,e.activity.activityStatus,e.activity.trigger]),
      [['activity','compaction','op','running','manual']]);
  });
}

for (const [scenario, reason] of [['budgetDisconnect',/context token budget/],['budget',/context token budget/],['error',/native failure/],['rpc',/rejected/]]) {
  test('AGY rejects ' + scenario + ' even if followed by end_turn', async t => {
    const f = fixture(t, scenario);
    await assert.rejects(f.run(), reason);
    assert.deepEqual(f.events.map(e => [e.activity.activityStatus, e.activity.trigger]),
      [['running','manual'], ['failed','manual']]);
  });
}

test('AGY automatic context drop keeps both tools in one turn without inferred progress', async t => {
  const f = fixture(t, 'auto');
  await f.turn();
  assert.deepEqual(f.events.filter(e => e.activity).map(e => e.activity.id), ['27000','2000']);
  assert.equal(f.events.at(-1).text, 'done');
  assert.equal(f.requests().filter(r => r.method === 'session/prompt').length, 1);
});

test('AGY host timeout after command dispatch is unconfirmed', async t => {
  assert.deepEqual(await fixture(t, 'timeout').run(), { outcome:'unconfirmed' });
});

test('AGY user cancellation still rejects', async t => {
  await assert.rejects(fixture(t, 'cancel').run(), { name:'AbortError' });
});

// Inject a deterministic stream fault after the child has received session/prompt.
// Wait for queued ACP updates to drain before reporting the broken pipe.
function breakTransport(t, code, abort) {
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, 'spawn', function (...args) {
    const result = spawn.apply(this, args);
    let output = '';
    this.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('test/drop')) {
        setImmediate(abort ?? (() => this.stdin.emit('error', Object.assign(new Error(code), { code }))));
      }
    });
    return result;
  });
}

for (const code of ['EPIPE', 'ECONNRESET']) {
  test('AGY reports unconfirmed after prompt transport failure ' + code, { timeout: 5000 }, async t => {
    breakTransport(t, code);
    const f = fixture(t, 'pipe');
    assert.deepEqual(await f.run(), { outcome: 'unconfirmed' });
    assert.deepEqual(f.events.map(e => e.activity.activityStatus), ['running']);
  });
}

test('AGY preserves explicit failure before EPIPE', { timeout: 5000 }, async t => {
  breakTransport(t, 'EPIPE');
  await assert.rejects(fixture(t, 'errorPipe').run(), /native failure/);
});

for (const scenario of ['broken', 'errorCancel']) {
  test('AGY preserves the first explicit error on ' + scenario, async t => {
    await assert.rejects(fixture(t, scenario).run(), /denied/);
  });
}

test('AGY preserves explicit failure before local cancellation', { timeout: 5000 }, async t => {
  const f = fixture(t, 'errorPipe');
  breakTransport(t, undefined, f.abort);
  await assert.rejects(f.run(), /native failure/);
  assert.deepEqual(f.events.map(e => e.activity.activityStatus), ['running', 'failed']);
});

for (const method of ['session/load', 'session/fork']) {
  test('ACP drains batched notifications before ' + method + ' and prompt replies', async t => {
    const f = fixture(t, 'batch');
    await f.turn(method === 'session/fork' ? { forkFromSessionId: 'parent' } : {});
    assert.deepEqual(f.requests().map(r => r.method), ['initialize', method, 'session/prompt']);
    assert.equal(f.events.filter(e => e.type === 'text_delta').map(e => e.text).join(''), 'new1new2');
  });
}
