import assert from 'node:assert/strict';
import test from 'node:test';
import { compactionProgress } from '../packages/dsh-hybrid-agent-loop/src/compaction-progress.mjs';

async function invoke(run, publish, controller = new AbortController()) {
  const state = compactionProgress(publish);
  try {
    await run((id, activityStatus, extra) => state.update({ id, activityStatus, ...extra }));
    controller.signal.throwIfAborted();
  } finally {
    state.close(controller.signal);
  }
}

test('automatic compaction filters metadata and ignores late failures', async () => {
  const updates = [];
  await invoke(progress => {
    for (const id of ['a', 'b']) {
      progress(id, 'running', { trigger: 'auto', detail: 'private', beforeTokens: 500, afterTokens: -1 });
      progress(id, 'completed', { trigger: 'unexpected', afterTokens: 0, durationMs: 1.5 });
      progress(id, 'failed');
    }
  }, update => updates.push(update));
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
