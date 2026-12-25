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
  const { capabilities } = driver;
  if (capabilities === undefined) return;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    throw new TypeError('externalAgents.registerDriver: capabilities must be an object');
  }
  for (const key of ['resume', 'fork', 'forkAtTurn', 'steer', 'mcpServers', 'reasoningEffort', 'systemPromptAppend']) {
    if (capabilities[key] !== undefined && typeof capabilities[key] !== 'boolean') {
      throw new TypeError(`externalAgents.registerDriver: capabilities.${key} must be boolean`);
    }
  }
  if (capabilities.forkAtTurn && !capabilities.fork) {
    throw new TypeError('externalAgents.registerDriver: capabilities.forkAtTurn requires fork');
  }
  for (const [key, allowed] of Object.entries({ permissions: ['readOnly', 'default', 'full'], inputModalities: ['text', 'image'] })) {
    const values = capabilities[key];
    if (values !== undefined && (!Array.isArray(values) || !values.length || !values.every(value => allowed.includes(value)))) {
      throw new TypeError(`externalAgents.registerDriver: capabilities.${key} must be a nonempty array of ${allowed.join(', ')}`);
    }
  }
}

export async function checkDriverTurn(driver, input, sink) {
  assertValidDriver(driver);
  const capabilities = driver.capabilities ?? {};
  const events = [];
  const handle = driver.startTurn(input, {
    emit(event) {
      events.push(event);
      sink.emit(event);
    },
    request: request => sink.request(request),
  });
  assert.equal(typeof handle?.done?.then, 'function', `${driver.id}: expected a synchronous handle with done`);
  await handle.done;
  if (handle.abort !== undefined) assert.equal(typeof handle.abort, 'function');
  assert.equal(typeof handle.steer === 'function', capabilities.steer === true);
  for (const event of events) {
    assert.match(event.type, /\S/);
    if (event.type === 'session_bound') assert.match(event.sessionId ?? event.externalSessionId, /\S/);
    if (event.type === 'turn_bound') assert.match(event.turnId, /\S/);
    if (event.type === 'activity') assert.match((event.activity ?? event).id, /\S/);
    if (event.type === 'text_delta' || event.type === 'reasoning_delta') assert.equal(typeof event.text, 'string');
    if (event.type === 'usage') {
      const usage = event.usage ?? event;
      assert.equal(usage.cachedInputTokens, undefined, 'Use cacheReadTokens instead of cachedInputTokens');
      assert.equal(usage.cacheCreationInputTokens, undefined, 'Use cacheWriteTokens instead of cacheCreationInputTokens');
      if (usage.contextWindow !== undefined) assert.ok(Number.isSafeInteger(usage.contextWindow) && usage.contextWindow > 0, 'contextWindow');
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
        if (usage[key] !== undefined) assert.ok(Number.isSafeInteger(usage[key]) && usage[key] >= 0, key);
      }
    }
  }
  return events;
}
