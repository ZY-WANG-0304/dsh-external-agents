import { Context } from '@deepseek-ai/cordis';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import SessionStore from '@deepseek-ai/dsh-session-store';
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import Projections from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native';
import Hybrid from '../packages/dsh-hybrid-agent-loop/src/index.mjs';

import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import * as Importer from '../packages/dsh-external-session-import/index.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';

const [root, mode, id] = process.argv.slice(2);
const ctx = new Context();
await ctx.plugin(Jsonl, { root: join(root, 'sessions') });
for (const service of [LlmRuntime, SessionStore, SessionData, Projections, SystemPrompt,
  Tools, NativeRegistry, AgentRegistry, Hybrid]) await ctx.plugin(service, {});
let handler, listSessions, thread, cwd;
let failNextRead = false;
ctx.provide('connection', { fetch: { register(route) {
  if (route.path.endsWith('/import')) handler = route.fetch;
  if (route.path.endsWith('/sessions')) listSessions = route.fetch;
  return () => {};
} } });
await ctx.plugin(Importer, {}).await();
ctx.externalAgents.registerDriver({
  contractVersion: 1, id: 'probe', provider: { id: 'probe', displayName: 'Probe' },
  initialModels: [{ id: 'default', name: 'Default' }],
  capabilities: { resume: true, permissions: ['default'] }, isAvailable: () => true,
  startTurn(input, sink) {
    thread = input.externalSessionId;
    cwd = input.cwd;
    sink.emit({ type: 'text_delta', text: 'ok' });
    return { done: Promise.resolve() };
  },
});
ctx.externalAgents.registerSessionImporter({
  contractVersion: 1, providerId: 'probe', sourceId: 'fixture', displayName: 'Fixture',
  async listProjects() { return []; },
  async listSessions() {
    return { sessions: ['source', 'native', 'other'].map(id => ({ id, cwd: root })) };
  },
  async readSession({ sessionId }) {
    // The next read is the final duplicate check after resolving the native ID.
    if (mode === 'eio') failNextRead = true;
    if (mode === 'contender' || mode === 'eio') process.send({ reading: sessionId });
    return { id: sessionId, externalSessionId: 'native', cwd: root, model: 'default',
      messages: [{ role: 'user', text: 'history' }] };
  },
});
if (mode === 'resume') {
  const { agent } = await ctx.agents.resume({ resumeSessionId: id });
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }));
  await agent.whenIdle();
  process.send({ thread, cwd }, () => process.exit(0));
} else {
  let fail = mode === 'failure' || mode === 'overlap';
  const reading = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  let scan;
  function browse() {
    const url = new URL('http://localhost/sessions?projectId=fixture');
    url.searchParams.set('source', JSON.stringify(['probe', 'fixture']));
    return listSessions(new Request(url));
  }
  if (mode === 'overlap' || mode === 'eio') {
    const openStored = ctx.sessionPersistence.open.bind(ctx.sessionPersistence);
    ctx.sessionPersistence.open = async (key, access, ...args) => {
      if (access === 'read' && failNextRead) {
        failNextRead = false;
        scan = browse();
        throw Object.assign(new Error('index read failure'), { code: 'EIO' });
      }
      const handle = await openStored(key, access, ...args);
      if (access === 'read' && mode === 'overlap' && fail) {
        const read = handle.read.bind(handle);
        handle.read = async (...params) => {
          const result = await read(...params);
          reading.resolve(key);
          await cleaned.promise;
          return result;
        };
      }
      return handle;
    };
  }
  if (fail) {
    const create = ctx.sessionPersistence.create.bind(ctx.sessionPersistence);
    ctx.sessionPersistence.create = async (...args) => {
      const handle = await create(...args);
      const proto = Object.getPrototypeOf(handle);
      const persist = proto.persistContiguous;
      proto.persistContiguous = async function (batch) {
        if (fail && batch.some(e => e.type === 'plugin:dsh-external-agents/session-import')) {
          if (mode === 'overlap' && !scan) {
            scan = browse();
            await reading.promise;
          }
          throw new Error('source disk failure');
        }
        return persist.call(this, batch);
      };
      ctx.sessionPersistence.create = create;
      return handle;
    };
  }
  const open = ctx.sessionData.open.bind(ctx.sessionData);
  ctx.sessionData.open = async (key, options) => {
    if (mode === 'pause' && options.mode === 'write') {
      process.send({ paused: key });
      await once(process, 'message');
    }
    return open(key, options);
  };
  const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const response = await handler(new Request('http://localhost/import', {
      method: 'POST', body: Buffer.concat(body), headers: { 'content-type': 'application/json' },
    }));
    if (fail) {
      res.setHeader('active-agents', String(ctx.agents.list().length));
      fail = false;
      if (scan) {
        cleaned.resolve();
        res.setHeader('failed-id', await reading.promise);
      }
    }
    if (scan) {
      const page = await scan;
      scan = undefined;
      res.setHeader('scan-status', String(page.status));
      if (page.ok) res.setHeader('visible', (await page.json()).sessions.map(item => item.id).join(','));
    }
    res.writeHead(response.status);
    res.end(await response.text());
  });
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
}
