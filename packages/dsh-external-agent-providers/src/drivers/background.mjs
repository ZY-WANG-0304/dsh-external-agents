// A CLI connection belongs to one turn. Keep it only while the host is
// subscribed and it still owns tasks. Never start a new model turn here.
export function backgroundSessions() {
  const listeners = new Map();
  const owners = new Set();
  return {
    api: {
      subscribeBackgroundEvents(id, emit) {
        if (listeners.has(id)) throw new Error('Background session already owned');
        listeners.set(id, emit);
        return () => {
          if (listeners.get(id) !== emit) return;
          listeners.delete(id);
          for (const owner of owners) if (owner.id === id && owner.detached) owner.close();
        };
      },
      cancelBackgroundTask(id, taskId) {
        for (const owner of owners) {
          if (owner.id === id && owner.tasks.has(taskId)) return owner.stop(taskId);
        }
        return false;
      },
    },
    turn(sink, stop) {
      const released = Promise.withResolvers();
      const owner = {
        tasks: new Set(), stop, detached: false,
        emit(event) {
          const { taskId, type } = event;
          if (type === 'task_started') {
            if (owner.detached || owner.tasks.has(taskId)) return;
            owner.tasks.add(taskId);
          } else if (!owner.tasks.has(taskId) && (owner.detached || type === 'task_updated')) return;
          if (type === 'task_notification') owner.tasks.delete(taskId);
          if (owner.detached) {
            try { listeners.get(owner.id)?.(event); }
            finally { if (!owner.tasks.size) owner.close(); }
          } else sink.emit(event);
        },
        finish(proc) {
          if (!owner.tasks.size || !listeners.has(owner.id)) return proc.complete();
          owner.detached = true;
          proc.detachTurn();
          released.resolve();
        },
        watch(proc, cleanup) {
          owner.close = proc.complete;
          owners.add(owner);
          const end = proc.done.finally(() => {
            owners.delete(owner);
            cleanup?.();
            for (const taskId of owner.tasks) {
              owner.emit({ type: 'task_notification', taskId, status: 'lost', summary: 'CLI connection closed; task termination unconfirmed' });
            }
          });
          return Promise.race([end, released.promise]);
        },
      };
      return owner;
    },
  };
}
