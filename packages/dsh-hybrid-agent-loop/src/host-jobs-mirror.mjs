/**
 * Optional host-side adapter that mirrors protocol-neutral external background
 * task events (`task_started` / `task_updated` / `task_notification`) onto
 * DSH's native `ctx.jobs` registry (`@deepseek-ai/dsh-jobs`).
 *
 * Protocol decoupling invariants:
 *   - Zero `@deepseek-ai/*` static imports; accesses `ctx.get?.('jobs')` lazily.
 *   - No-ops cleanly when `@deepseek-ai/dsh-jobs` is not mounted (e.g. minimal
 *     presets or standalone driver tests).
 *   - Drivers and `driver-v1.mjs` never know about `ctx.jobs` or `JobId`.
 *   - Prevents double-wakeup with `dsh-tool-jobs` by marking mirrored settlements
 *     as awaited when the caller owns inbox delivery (in-turn CLI handling or
 *     `BackgroundEventHub`).
 */

function mapTaskKindToJobKind(kind) {
  switch (kind) {
    case 'shell': return 'bash';
    case 'agent': return 'subagent';
    case 'monitor': return 'external-monitor';
    default: return 'external-task';
  }
}

function mapTerminalStatus(status) {
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'lost') return 'failed';
  return 'killed';
}

function formatJobLabel(engine, task) {
  const desc = typeof task?.description === 'string' && task.description.trim()
    ? task.description.trim()
    : String(task?.taskId || 'background task');
  const waitTag = task?.awaited ? ' (awaited)' : '';
  return `[${engine}] ${desc}${waitTag}`;
}

/**
 * Create a session-scoped mirror from external `task_*` events to DSH `ctx.jobs`.
 *
 * @param {{
 *   getJobs: () => any;
 *   getOwnerFiber?: (sessionId: string) => any;
 *   warn?: (...args: any[]) => void;
 * }} deps
 */
export function createHostJobsMirror(deps) {
  const { getJobs, warn } = deps;
  /** Map<`${sessionId}:${engine}:${taskId}`, { sessionId, engine, taskId, jobId, handle, deferred, settled, jobs }> */
  const entries = new Map();

  const settleEntry = (key, entry, outcome, suppressHostDelivery = true) => {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.teardownTimer);
    entries.delete(key);
    try {
      // Attach a live waiter right before resolving `done` so `dsh-jobs` sets
      // `event.awaited = true` and `dsh-tool-jobs` does not emit a duplicate
      // completion message on top of the external CLI / BackgroundEventHub flow.
      if (suppressHostDelivery && typeof entry.jobs?.wait === 'function') {
        Promise.resolve(entry.jobs.wait(entry.jobId, 5_000, entry.sessionId)).catch(() => {});
      }
    } catch (error) {
      warn?.('Failed to mark mirrored external job as awaited before settlement', error);
    }
    entry.deferred.resolve(outcome);
  };

  const startEntry = (jobs, key, sessionId, engine, task, onCancel) => {
    const ownerFiber = deps.getOwnerFiber?.(sessionId);
    const deferred = Promise.withResolvers();
    let jobHandle = null;
    const entry = {
      sessionId,
      engine,
      taskId: task.taskId,
      jobId: null,
      handle: null,
      deferred,
      settled: false,
      jobs,
    };
    try {
      const started = jobs.start({
        kind: mapTaskKindToJobKind(task.kind),
        label: formatJobLabel(engine, task),
        owner: sessionId,
        run(handle) {
          jobHandle = handle;
          return {
            cancel(reason) {
              if (entry.settled) return;
              // LocalJobs awaits done before agent/disposed. Only teardown
              // may abandon an unconfirmed stop, never an ordinary kill.
              // The reason is caller-provided. Cordis clears a disposed
              // fiber's uid and hides unloading services from strict lookup.
              const teardown = ownerFiber?.uid === null || !getJobs();
              const abandon = () => {
                if (entry.settled) return;
                settleEntry(key, entry, { status: 'failed', detail: 'Teardown; termination unconfirmed' });
              };
              if (teardown) entry.teardownTimer ??= setTimeout(abandon, 3000);
              // jobs.kill marks the job stopping. Only the CLI terminal event
              // or teardown may settle it, never a successful stdin write.
              let request;
              try {
                if (!onCancel) throw new Error('This driver cannot stop external tasks');
                request = onCancel(reason);
                if (request === false) throw new Error('External task stop declined');
              } catch (error) {
                if (teardown) return abandon();
                throw error;
              }
              const reportFailure = error => {
                if (entry.settled) return;
                if (teardown) return abandon();
                warn?.('External task stop failed', error);
                entry.handle?.updateProgress?.('Stop failed; termination unconfirmed');
              };
              Promise.resolve(request).then(accepted => {
                if (accepted === false) reportFailure('declined');
              }, reportFailure);
            },
            done: deferred.promise,
          };
        },
      });
      entry.jobId = started?.id ?? jobHandle?.id ?? null;
      entry.handle = jobHandle;
      if (entry.jobId) {
        entries.set(key, entry);
        return entry;
      }
    } catch (error) {
      if (error?.code === 'JOB_CONTROLLER_UNAVAILABLE') return null;
      warn?.(`Failed to mirror external task "${task.taskId}" to ctx.jobs`, error);
    }
    return null;
  };

  return {
    /**
     * Observe one protocol-neutral background task event and mirror it into
     * DSH's native `ctx.jobs` registry when mounted.
     *
     * @param {{
     *   sessionId: string;
     *   engine: string;
     *   eventType: 'task_started' | 'task_updated' | 'task_notification';
     *   task: any;
     *   suppressHostDelivery?: boolean;
     *   onCancel?: (reason?: string) => void;
     * }} params
     * @returns {boolean} true if mirrored to `ctx.jobs`
     */
    observe({ sessionId, engine, eventType, task, suppressHostDelivery = true, onCancel }) {
      const jobs = getJobs?.();
      if (!jobs || typeof jobs.start !== 'function') return false;
      const taskId = typeof task?.taskId === 'string' ? task.taskId.trim() : '';
      if (!sessionId || !engine || !taskId) return false;

      const key = JSON.stringify([sessionId, engine, task.externalSessionId, taskId]);
      let entry = entries.get(key);

      if (eventType === 'task_started') {
        if (!entry) {
          entry = startEntry(jobs, key, sessionId, engine, { ...task, taskId }, onCancel);
          if (!entry) return false;
        }
        if (typeof task.detail === 'string' && task.detail) {
          entry.handle?.updateProgress?.(task.detail);
          entry.handle?.append?.(`${task.detail}\n`);
        }
        return true;
      }

      if (eventType === 'task_updated') {
        if (!entry) return false;
        if (typeof task.detail === 'string' && task.detail) {
          entry.handle?.updateProgress?.(task.detail);
          entry.handle?.append?.(`${task.detail}\n`);
        }
        return true;
      }

      if (eventType === 'task_notification') {
        if (!entry) {
          entry = startEntry(jobs, key, sessionId, engine, { ...task, taskId }, onCancel);
          if (!entry) return false;
        }
        const summary = typeof task.summary === 'string' ? task.summary.trim() : '';
        if (summary) {
          entry.handle?.append?.(`${summary}\n`);
        }
        const status = mapTerminalStatus(task.status);
        settleEntry(
          key,
          entry,
          {
            status,
            ...(summary ? { detail: summary, result: summary } : { detail: String(task.status || status) }),
          },
          suppressHostDelivery,
        );
        return true;
      }

      return false;
    },

    disposeSession(sessionId) {
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.sessionId === sessionId) {
          settleEntry(key, entry, { status: 'failed', detail: 'Session disposed; termination unconfirmed' }, true);
        }
      }
    },

    disposeDriver(engine) {
      for (const [key, entry] of [...entries.entries()]) {
        if (entry.engine === engine) {
          settleEntry(key, entry, { status: 'failed', detail: 'Driver unregistered; termination unconfirmed' }, true);
        }
      }
    },

    disposeAll() {
      for (const [key, entry] of [...entries.entries()]) {
        settleEntry(key, entry, { status: 'failed', detail: 'Service disposed; termination unconfirmed' }, true);
      }
    },

    get activeCount() {
      return entries.size;
    },
  };
}
