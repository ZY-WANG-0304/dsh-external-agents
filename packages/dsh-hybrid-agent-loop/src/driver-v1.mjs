import assert from 'node:assert/strict';

/**
 * Validate an `ExternalAgentDriver` v1 object at registration time.
 * @param {any} driver
 */
export function assertValidDriver(driver) {
  if (!driver || typeof driver !== 'object') {
    throw new TypeError('externalAgents.registerDriver: driver must be an object');
  }
  if (driver.contractVersion !== 1) {
    throw new TypeError(
      `externalAgents.registerDriver: unsupported contractVersion "${String(driver.contractVersion)}" (expected 1)`,
    );
  }
  if (typeof driver.id !== 'string' || driver.id.trim().length === 0) {
    throw new TypeError('externalAgents.registerDriver: driver.id must be a non-empty string');
  }
  if (
    !driver.provider ||
    typeof driver.provider.id !== 'string' ||
    driver.provider.id.trim().length === 0 ||
    typeof driver.provider.displayName !== 'string' ||
    driver.provider.displayName.trim().length === 0
  ) {
    throw new TypeError(
      'externalAgents.registerDriver: driver.provider must provide non-empty id and displayName',
    );
  }
  if (typeof driver.startTurn !== 'function') {
    throw new TypeError('externalAgents.registerDriver: driver.startTurn must be a function');
  }
  if (driver.compact !== undefined && typeof driver.compact !== 'function') {
    throw new TypeError('externalAgents.registerDriver: driver.compact must be a function');
  }
  const { capabilities } = driver;
  if (capabilities === undefined) return;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw new TypeError('externalAgents.registerDriver: capabilities must be an object');
  }
  for (const key of ['resume', 'fork', 'forkAtTurn', 'steer', 'safeNoticeSteer', 'backgroundEvents', 'mcpServers', 'skills', 'reasoningEffort', 'systemPromptAppend']) {
    if (capabilities[key] !== undefined && typeof capabilities[key] !== 'boolean') {
      throw new TypeError(`externalAgents.registerDriver: capabilities.${key} must be boolean`);
    }
  }
  if (capabilities.forkAtTurn && !capabilities.fork) {
    throw new TypeError('externalAgents.registerDriver: capabilities.forkAtTurn requires fork');
  }
  if (capabilities.backgroundEvents && typeof driver.subscribeBackgroundEvents !== 'function') {
    throw new TypeError('externalAgents.registerDriver: capabilities.backgroundEvents requires subscribeBackgroundEvents(externalSessionId, onEvent)');
  }
  for (const [key, allowed] of Object.entries({ permissions: ['readOnly', 'default', 'full'], inputModalities: ['text', 'image'] })) {
    const values = capabilities[key];
    if (values !== undefined && (!Array.isArray(values) || !values.length || !values.every(value => allowed.includes(value)))) {
      throw new TypeError(`externalAgents.registerDriver: capabilities.${key} must be a nonempty array of ${allowed.join(', ')}`);
    }
  }
}

export function validateBackgroundTaskEvent(event) {
  assert.ok(event && typeof event === 'object', 'background task event must be an object');
  assert.ok(
    event.type === 'task_started' || event.type === 'task_updated' || event.type === 'task_notification',
    'background task event.type',
  );
  const task = event.task ?? event;
  assert.match(task.taskId, /\S/, 'taskId');
  if (task.kind !== undefined) {
    assert.ok(['shell', 'agent', 'monitor', 'other'].includes(task.kind), 'task.kind');
  }
  if (event.type === 'task_started') {
    assert.equal(typeof task.description, 'string', 'task.description');
  } else if (task.description !== undefined) {
    assert.equal(typeof task.description, 'string', 'task.description');
  }
  if (task.awaited !== undefined) {
    assert.equal(typeof task.awaited, 'boolean', 'task.awaited');
  }
  if (event.type === 'task_notification') {
    assert.ok(['completed', 'failed', 'killed', 'interrupted', 'lost'].includes(task.status), 'task.status');
  } else if (task.status !== undefined) {
    assert.equal(task.status, 'running', 'task.status');
  }
  if (task.detail !== undefined) assert.equal(typeof task.detail, 'string', 'task.detail');
  if (task.summary !== undefined) assert.equal(typeof task.summary, 'string', 'task.summary');
}

function checkEvent(event) {
  assert.match(event.type, /\S/);
  if (event.type === 'session_bound') assert.match(event.sessionId ?? event.externalSessionId, /\S/, 'sessionId');
  if (event.type === 'turn_bound' || (event.type === 'session_bound' && event.turnId !== undefined)) {
    assert.match(event.turnId, /\S/, 'turnId');
  }
  if (event.type === 'activity') {
    const activity = event.activity ?? event;
    assert.match(activity.id, /\S/, 'activity.id');
    assert.ok(['running', 'completed', 'failed', 'declined', 'interrupted', 'reported'].includes(activity.activityStatus), 'activityStatus');
    if (activity.kind !== undefined) {
      assert.ok(['tool', 'command', 'file', 'search', 'mcp', 'other', 'agent', 'plan', 'approval', 'compaction'].includes(activity.kind), 'activity.kind');
    }
    for (const key of ['toolName', 'detail']) {
      if (activity[key] !== undefined) assert.equal(typeof activity[key], 'string', key);
    }
    if (activity.isError !== undefined) assert.equal(typeof activity.isError, 'boolean', 'isError');
    if (activity.todos !== undefined) assert.ok(Array.isArray(activity.todos), 'todos');
    if (activity.meta !== undefined) assert.ok(activity.meta !== null && typeof activity.meta === 'object', 'meta');
  }
  if (event.type === 'text_delta' || event.type === 'reasoning_delta') {
    assert.equal(typeof event.text, 'string', 'text');
    if (event.itemId !== undefined) assert.match(event.itemId, /\S/, 'itemId');
    if (event.replace !== undefined) assert.equal(typeof event.replace, 'boolean', 'replace');
    if (event.type === 'text_delta' && event.phase !== undefined) {
      assert.ok(event.phase === 'commentary' || event.phase === 'final', 'phase');
    }
  }
  if (event.type === 'notice') assert.equal(typeof (event.text ?? event.message), 'string', 'notice');
  if (event.type === 'retry') {
    const retry = event.retry ?? event;
    if (retry.attempt !== undefined) assert.ok(Number.isSafeInteger(retry.attempt) && retry.attempt >= 1, 'attempt');
    if (retry.maxRetries !== undefined) assert.ok(Number.isSafeInteger(retry.maxRetries) && retry.maxRetries >= 1, 'maxRetries');
    if (retry.delayMs !== undefined) assert.ok(Number.isSafeInteger(retry.delayMs) && retry.delayMs >= 0 && retry.delayMs <= 2_147_483_647, 'delayMs');
    if (retry.status !== undefined) assert.ok(Number.isSafeInteger(retry.status) && retry.status >= 100 && retry.status <= 599, 'status');
  }
  if (event.type === 'finish') {
    assert.ok(event.reason === 'stop' || event.reason === 'max-tokens' || event.reason === 'max_tokens', 'finish.reason');
  }
  if (event.type === 'task_started' || event.type === 'task_updated' || event.type === 'task_notification') {
    validateBackgroundTaskEvent(event);
  }
  if (event.type === 'usage') {
    const usage = event.usage ?? event;
    assert.equal(usage.cachedInputTokens, undefined, 'Use cacheReadTokens instead of cachedInputTokens');
    assert.equal(usage.cacheCreationInputTokens, undefined, 'Use cacheWriteTokens instead of cacheCreationInputTokens');
    if (usage.contextWindow !== undefined) assert.ok(Number.isSafeInteger(usage.contextWindow) && usage.contextWindow > 0, 'contextWindow');
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
      if (usage[key] !== undefined) assert.ok(Number.isSafeInteger(usage[key]) && usage[key] >= 0, key);
    }
  }
}

function stopCheckedHandle(handle) {
  try { Promise.resolve(handle?.abort?.()).catch(() => {}); } catch {}
}

function observeRejectedHandle(handle) {
  try { Promise.resolve(handle?.done).catch(() => {}); } catch {}
}

export async function checkDriverTurn(driver, input, sink) {
  assertValidDriver(driver);
  const events = [];
  const controller = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  const completion = Promise.withResolvers();
  const deny = () => ({ kind: 'approval', allow: false });
  const closedRequest = completion.promise.then(deny, deny);
  let handle, closed = false;
  const fail = error => {
    if (closed) return;
    closed = true;
    completion.reject(error);
    controller.abort(error);
  };
  const cancel = () => fail(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    handle = driver.startTurn({ ...input, signal }, {
      emit(event) {
        if (closed) return;
        try {
          checkEvent(event);
          events.push(event);
          Promise.resolve(sink.emit(event)).catch(fail);
        } catch (error) { fail(error); }
      },
      async request(request) {
        if (closed) return deny();
        try {
          const result = await Promise.race([closedRequest, sink.request(request)]);
          return closed ? deny() : result;
        } catch (error) {
          fail(error);
          return deny();
        }
      },
    });
    const expected = `${driver.id}: expected a synchronous handle with done`;
    if (typeof handle?.then === 'function') {
      Promise.resolve(handle).then(late => {
        observeRejectedHandle(late);
        stopCheckedHandle(late);
      }).catch(() => {});
      observeRejectedHandle(handle);
      assert.fail(expected);
    }
    const done = handle?.done;
    assert.equal(typeof done?.then, 'function', expected);
    Promise.resolve(done).then(() => {
      closed = true;
      completion.resolve(events);
    }, fail);
    if (handle.abort !== undefined) assert.equal(typeof handle.abort, 'function', 'abort');
    if (handle.steer !== undefined) assert.equal(typeof handle.steer, 'function', 'steer');
    assert.equal(typeof handle.steer === 'function', driver.capabilities?.steer === true, 'capabilities.steer');
  } catch (error) { fail(error); }
  try { return await completion.promise; }
  catch (error) {
    stopCheckedHandle(handle);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
