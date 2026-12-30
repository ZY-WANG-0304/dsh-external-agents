import assert from 'node:assert/strict';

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
