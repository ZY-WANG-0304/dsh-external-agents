export function requireForkChild(parentId, childId) {
  if (typeof childId !== 'string' || !childId.trim() || childId.trim() === parentId.trim()) {
    throw Object.assign(new Error('Fork did not return a distinct child session ID'), {
      code: 'EXTERNAL_INVALID_FORK_RESULT',
    });
  }
  return childId;
}
