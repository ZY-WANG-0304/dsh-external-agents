import assert from 'node:assert/strict';
import test from 'node:test';
import { runInvocation } from '../packages/dsh-hybrid-agent-loop/src/runtime.mjs';
import { sessionProjection } from '../packages/dsh-hybrid-agent-loop/src/session-projection.mjs';

async function invoke(run, compaction, controller = new AbortController()) {
  const calls = [];
  await runInvocation(() => ({
    driver: { id: 'test', startTurn(_, sink) {
      const progress = (id, activityStatus, extra) => sink.emit({ type: 'activity',
        activity: { kind: 'compaction', toolName: 'compaction', id, activityStatus, ...extra } });
      return { done: Promise.resolve().then(() => run(progress, sink)) };
    } },
    capabilities: {}, signal: controller.signal, plan: { mode: 'fresh' },
    output: {
      compaction, admit() {}, describeTool: a => a, startTool: a => calls.push(a.toolName),
      completeTool() {}, text: (_, text) => calls.push(text), finish: () => calls.push('finish'), fail() {},
    },
    saveBinding() {}, policyMatches: () => true, checkOwner() {}, buildEffectivePrompt: () => 'hi',
    markFailed() {}, warn() {}, cwd: '/tmp', imageAttachments: [],
    prepareContributions: async () => ({
      mcpServers: {}, systemPromptAppends: [], promptPrefixes: [], env: {}, skills: [],
      confirm() {}, async cleanup() {},
    }),
    live: { lifetime: controller.signal, head() {}, onDiscard: () => () => {} }, liveEligible: () => false,
  }));
  return calls;
}

test('automatic compaction is status only and permits later tools and final text', async () => {
  const updates = [];
  const calls = await invoke((progress, sink) => {
    for (const id of ['a', 'b']) {
      progress(id, 'running', { trigger: 'auto', detail: 'private', beforeTokens: 500, afterTokens: -1 });
      progress(id, 'completed', { trigger: 'unexpected', afterTokens: 0, durationMs: 1.5 });
      progress(id, 'failed');
    }
    sink.emit({ type: 'activity', activity: { id: 'file', kind: 'file', toolName: 'read', activityStatus: 'completed' } });
    sink.emit({ type: 'text_delta', text: 'ok' });
    sink.emit({ type: 'finish' });
  }, update => updates.push(update));
  assert.deepEqual(calls, ['read', 'ok', 'finish']);
  assert.deepEqual(updates, ['a', 'b'].flatMap(id => [
    { id, status: 'running', trigger: 'auto', beforeTokens: 500 }, { id, status: 'completed', trigger: 'auto', afterTokens: 0 },
  ]));
});

test('unfinished compaction is unconfirmed on normal exit or disconnect and cancelled on abort', async () => {
  for (const mode of ['normal', 'disconnect', 'cancel']) {
    const controller = new AbortController();
    const updates = [];
    const result = invoke(progress => {
      progress('x', 'running');
      if (mode === 'cancel') controller.abort();
      if (mode === 'disconnect') throw new Error('offline');
    }, update => updates.push(update.status), controller);
    if (mode === 'normal') await result;
    else await assert.rejects(result, mode === 'cancel' ? /abort/i : /offline/);
    assert.deepEqual(updates, ['running', mode === 'cancel' ? 'cancelled' : 'unconfirmed']);
  }
  assert.deepEqual(await invoke(progress => progress('old', 'running')), ['finish']);
});

test('status survives session replay as ignorable metadata outside model history', async () => {
  const { Session } = await import('@deepseek-ai/dsh-session-store');
  const { ArraySessionData } = await import('@deepseek-ai/dsh-session-data');
  const { checkSessionLog } = await import('@deepseek-ai/dsh-session');
  const restore = seed => Session.fromData(new ArraySessionData(
    checkSessionLog('compact-test', undefined, seed, undefined, 'snapshot'),
  ), { mode: 'create' });
  const session = restore();
  const output = sessionProjection({ session, turn: 4 });
  output.compaction({ id: 'abc', status: 'completed' });
  const replay = restore(JSON.parse(JSON.stringify(session.snapshotEvents())));
  assert.deepEqual(replay.deriveMessages(), []);
  const [event] = replay.snapshotEvents();
  assert.equal(event.ignorable, true);
  assert.equal(event.type, 'plugin:dsh-external-agents/compaction');
  assert.deepEqual(event.data, { turn: 4, id: 'abc', status: 'completed' });
});

test('chat hides successful automatic compaction immediately and on replay', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../packages/dsh-external-agent-providers/src/client.js', import.meta.url), 'utf8');
  let plugin, definition, dictionaries;
  const nodes = new Map();
  const React = {
    createElement(type, props, ...children) {
      assert.notEqual(type, 'button');
      return children.join('');
    },
  };
  new Function('window', source)({ __ModuleLoader__: { load({ factory }) {
    plugin = factory(name => { if (name === 'react') return React; throw Error(name); });
  } } });
  plugin.apply({
    effect(fn) { fn(); },
    locale: { register(_, dict) { dictionaries = dict; } },
    uiConversation: { events: { register(value) { definition = value; } } },
    slots: {
      inject(_, fn) { fn(); },
      register(options, Component) {
        if (options.name === 'conversation.chat.node') nodes.set(options.key, Component);
        assert.notEqual(options.name, 'conversation.input.dock');
      },
    },
  });
  assert.equal(definition.target, 'chat');
  const render = (node, locale) => nodes.get(node.kind)({ node, t: key => dictionaries[locale][key] });
  const match = (seq, status, extra = {}) => ({
    event: { seq, type: 'plugin:dsh-external-agents/compaction', data: { turn: 3, id: 'x', status, ...extra } },
    location: { kind: 'turn', turn: { turn: 3, status: 'open' } },
  });
  const start = match(10, 'running', { beforeTokens: 345 });
  const end = match(13, 'completed', { afterTokens: 120 });
  const id = entry => definition.match(entry.event).id;
  assert.equal(id(start), id(end));
  assert.notEqual(id(start), id(match(14, 'running', { id: 'y' })));
  assert.notEqual(id(start), id(match(15, 'running', { turn: 4 })));
  assert.equal(definition.match({ type: 'compaction/start' }), null);
  const build = (...matches) => {
    const context = { matches, id: id(matches[0]), key: 'stable' };
    if (definition.match(matches[0].event).role === 'start') {
      context.state = definition.start(context, matches[0]);
      for (const update of matches.slice(1)) context.state = definition.update(context, update);
    }
    return definition.buildViewNode(context);
  };
  const cancelled = build(match(21, 'cancelled', { trigger: 'manual', turn: undefined }));
  assert.match(render(cancelled, 'zh'), /可能已生效/);
  assert.match(render(cancelled, 'en'), /before retrying/);
  const row = build(start);
  assert.equal(row.anchorSeq, 10);
  assert.equal(row.groupTree, 'turn');
  assert.equal(row.location, start.location);
  assert.match(render(row, 'zh'), /正在压缩.*345/);
  assert.doesNotMatch(render(row, 'en'), /ms/);
  assert.equal(build(start, end)?.visibility, 'hidden');
  assert.equal(row.visibility, 'visible');
  assert.equal(build(end).visibility, 'hidden');
  assert.equal(build(start, end).key, row.key);
  const manual = match(22, 'cancelled', { trigger: 'manual' });
  assert.equal(id(manual), id(start));
  assert.equal(build(start, manual).data.status, 'cancelled');
  assert.equal(build(start, match(14, 'no_change')).visibility, 'hidden');
  start.location.turn.status = 'closed';
  assert.equal(build(start, end)?.visibility, 'hidden');
  assert.match(render(build(start), 'zh'), /未确认/);
  assert.match(render(build(match(18, 'failed')), 'zh'), /失败/);
  assert.match(render(build(match(20, 'cancelled')), 'zh'), /取消/);
});

test('compaction normalizes terminal errors and preserves the first known trigger', async () => {
  for (const [status, expected] of [['declined', 'failed'], ['interrupted', 'cancelled'], ['completed', 'failed']]) {
    const updates = [];
    await invoke(progress => {
      progress('a', 'running', { trigger: 'manual' });
      progress('a', status, { isError: status === 'completed', trigger: 'auto' });
      progress('a', 'completed');
    }, update => updates.push(update));
    assert.deepEqual(updates.map(u => [u.status, u.trigger]), [['running', 'manual'], [expected, 'manual']]);
  }
});

test('running updates enrich one activity and ignore unchanged or invalid fields', async () => {
  const rows = [];
  await invoke(progress => {
    progress('x', 'running', { beforeTokens: 0 });
    progress('x', 'running', { trigger: 'manual', beforeTokens: 230, durationMs: 77 });
    progress('x', 'running', { trigger: 'auto', beforeTokens: -1, durationMs: 77 });
    progress('x', 'failed', { trigger: 'auto', afterTokens: 5 });
    progress('x', 'running', { durationMs: 88 });
  }, update => rows.push(update));
  assert.deepEqual(rows.map(r => [r.status, r.trigger]), [
    ['running', 'unknown'], ['running', 'manual'], ['failed', 'manual'],
  ]);
  assert.deepEqual(Object.assign({}, ...rows), {
    id: 'x', trigger: 'manual', status: 'failed', beforeTokens: 230, durationMs: 77, afterTokens: 5,
  });
});
