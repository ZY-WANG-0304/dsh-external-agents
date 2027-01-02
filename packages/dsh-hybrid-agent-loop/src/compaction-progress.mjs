export function compactionProgress(publishCompaction) {
  const compactions = new Map();
  return {
    update(activity) {
      const { id, activityStatus } = activity;
      let status = activityStatus;
      if (status === 'interrupted') status = 'cancelled';
      else if (status === 'declined' || (status === 'completed' && activity.isError)) status = 'failed';
      else if (!['running', 'completed', 'failed'].includes(status)) return;
      const prior = compactions.get(id);
      if (prior && prior.status !== 'running') return;
      const source = ['auto', 'manual'].includes(activity.trigger) ? activity.trigger : 'unknown';
      const trigger = prior && prior.trigger !== 'unknown' ? prior.trigger : source;
      const update = { id, status, trigger };
      for (const key of ['beforeTokens', 'afterTokens', 'durationMs']) {
        if (Number.isSafeInteger(activity[key]) && activity[key] >= 0) update[key] = activity[key];
      }
      if (prior && Object.keys(update).every(key => prior[key] === update[key])) return;
      compactions.set(id, { ...prior, ...update });
      publishCompaction(update);
    },
    close(signal) {
      for (const [id, { status, trigger }] of compactions) {
        if (status === 'running') publishCompaction({ id, trigger, status: signal.aborted ? 'cancelled' : 'unconfirmed' });
      }
      compactions.clear();
    },
  };
}
