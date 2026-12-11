// A private temporary SQLite database spills summary rows to disk and removes the
// file on close. The renderer only receives one window of projects and sessions.
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';

export const PROJECT_PAGE = 32;
export const SESSION_PAGE = 40;

export function createCatalog(source, describe, summarize, parentSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, source.signal, parentSignal]);
  const db = new DatabaseSync(''); // SQLite-managed temporary file
  db.exec(`PRAGMA cache_size=-1024; PRAGMA max_page_count=32768;
    CREATE TABLE project (id TEXT PRIMARY KEY, title TEXT, path TEXT, invalid INTEGER, existing INTEGER, error TEXT, inherit INTEGER DEFAULT 0);
    CREATE TABLE session (project TEXT, id TEXT, title TEXT, updatedAt, time INTEGER, pick INTEGER DEFAULT 0, imported INTEGER DEFAULT 0, UNIQUE(project,id));
    CREATE TABLE project_count(project TEXT PRIMARY KEY, n INTEGER DEFAULT 0, chosen INTEGER DEFAULT 0, imported INTEGER DEFAULT 0);
    CREATE TRIGGER project_count_init AFTER INSERT ON project BEGIN
      INSERT INTO project_count(project) VALUES(new.id); END;
    CREATE TRIGGER session_count_insert AFTER INSERT ON session BEGIN
      UPDATE project_count SET n=n+1,chosen=chosen+new.pick,imported=imported+new.imported WHERE project=new.project; END;
    CREATE TRIGGER session_count_update AFTER UPDATE OF pick,imported ON session BEGIN
      UPDATE project_count SET chosen=chosen+new.pick-old.pick,imported=imported+new.imported-old.imported WHERE project=new.project; END;
    CREATE INDEX project_path ON project(path,id);
    CREATE TABLE group_choice(path TEXT PRIMARY KEY, inherit INTEGER);
    CREATE INDEX session_project ON session(project,time DESC);`);
  const getProject = db.prepare('SELECT * FROM project WHERE id=?');
  const addProject = db.prepare('INSERT INTO project VALUES(?,?,?,?,?,NULL,?)');
  const addSession = db.prepare('INSERT OR IGNORE INTO session VALUES(?,?,?,?,?,?,0)');
  const listSessions = db.prepare('SELECT id,title,updatedAt,pick,imported FROM session WHERE project=? ORDER BY rowid LIMIT ? OFFSET ?');
  let totalsRevision = -1;
  let totals;
  let selectFuture = false;
  let done = false, error = '', current = '', writes = 0;

  async function emit(project, raw) {
    signal.throwIfAborted();
    current = project.id;
    let record = getProject.get(current);
    if (!record) {
      const p = await describe(project);
      signal.throwIfAborted();
      const choice = db.prepare('SELECT inherit FROM group_choice WHERE path=?').get(p.path ?? '');
      addProject.run(p.id, p.title, p.path ?? '', Number(p.invalid), Number(p.existing), Number(!p.invalid && (choice?.inherit ?? selectFuture)));
      record = getProject.get(current);
    }
    if (raw) {
      const session = summarize(raw);
      if (session) {
        const time = typeof session.updatedAt === 'number' ? session.updatedAt : Date.parse(session.updatedAt);
        addSession.run(current, session.id, session.title.slice(0, 512), session.updatedAt, Number.isFinite(time) ? time : 0, record.inherit);
      }
    }
    if (++writes % 40 === 0) await yieldTurn();
  }

  async function scan() {
    const importer = source.importer;
    if (importer.scan) return importer.scan({ signal, emit });
    for (const project of await importer.listProjects({ signal })) {
      await emit(project);
      if (getProject.get(project.id).invalid) continue;
      try {
        let cursor;
        do {
          const page = await importer.listSessions({ projectId: project.id, cursor, signal });
          for (const session of page.sessions) await emit(project, session);
          if (page.cursor && page.cursor === cursor) throw new Error('Repeated session cursor');
          cursor = page.cursor;
        } while (cursor);
      } catch (err) {
        signal.throwIfAborted();
        db.prepare('UPDATE project SET error=? WHERE id=?').run(err.message, project.id);
      }
    }
  }

  function updateTotals() {
    if (totalsRevision === writes) return;
    totals = db.prepare(`SELECT coalesce(sum(c.n>c.imported),0) AS eligible,
      coalesce(sum(c.chosen>0),0) AS chosenProjects,
      coalesce(sum((c.chosen>0) AND c.chosen=c.n-c.imported),0) AS fullProjects,
      coalesce(sum(c.chosen),0) AS chosenSessions,(coalesce(max(p.inherit),0) OR EXISTS(SELECT 1 FROM group_choice WHERE inherit=1)) AS bulk
      FROM project p JOIN project_count c ON c.project=p.id WHERE p.invalid=0`).get();
    totalsRevision = writes;
  }

  return {
    async start(prepare) {
      try { await prepare(signal); signal.throwIfAborted(); await scan(); }
      catch (e) { if (!signal.aborted) error = e.message; }
      finally { done = true; current = ''; writes++; }
    },
    status() { updateTotals(); return { ...totals, done, error, current, revision: String(writes), bulk: selectFuture || Boolean(totals.bulk) }; },
    projectsForView(source, showInvalid) {
      return db.prepare(`SELECT ? AS source,p.*,c.n AS count,c.chosen,c.n-c.imported AS available
        FROM project p JOIN project_count c ON c.project=p.id ${showInvalid ? '' : 'WHERE p.invalid=0'}
        ORDER BY p.path,p.id`).iterate(source);
    },
    newerCount(project, time) {
      return db.prepare('SELECT count(*) AS n FROM session WHERE project=? AND time>?').get(project,time).n;
    },
    sessionsForView(source, project, offset, maxTime = Number.MAX_SAFE_INTEGER) {
      return db.prepare(`SELECT id,title,updatedAt,pick,imported,time,? AS source,project
        FROM session WHERE project=? AND time<=? ORDER BY time DESC,rowid LIMIT -1 OFFSET ?`).iterate(source,project,maxTime,offset);
    },
    select({ project, group, session, checked, imported }) {
      const pick = Number(checked === true);
      if (group != null) {
        db.prepare('INSERT OR REPLACE INTO group_choice VALUES(?,?)').run(group, pick);
        for (const p of db.prepare('SELECT id FROM project WHERE path=?').all(group)) this.select({ project:p.id, checked });
      } else if (session != null) {
        db.prepare('UPDATE session SET pick=?, imported=max(imported,?) WHERE project=? AND id=? AND imported=0').run(pick, Number(imported === true), project, session);
      } else if (project != null) {
        db.prepare('UPDATE project SET inherit=? WHERE id=? AND invalid=0').run(pick, project);
        db.prepare('UPDATE session SET pick=? WHERE project=? AND imported=0 AND EXISTS(SELECT 1 FROM project WHERE id=? AND invalid=0)').run(pick, project, project);
      } else {
        db.exec('DELETE FROM group_choice');
        selectFuture = !!pick;
        db.prepare('UPDATE project SET inherit=? WHERE invalid=0').run(pick);
        db.prepare('UPDATE session SET pick=? WHERE imported=0 AND project IN (SELECT id FROM project WHERE invalid=0)').run(pick);
      }
      writes++;
    },
    selected(after, project) {
      if (project != null) return db.prepare('SELECT rowid AS cursor,id FROM session WHERE project=? AND pick=1 AND rowid>? ORDER BY rowid LIMIT 40').all(project, after);
      return db.prepare('SELECT rowid AS cursor,id,title,path FROM project WHERE invalid=0 AND rowid>? AND EXISTS(SELECT 1 FROM session WHERE project=project.id AND pick=1) ORDER BY rowid LIMIT 32').all(after);
    },
    finishProject(id) {
      // Successful sessions have already been cleared individually. Preserve failures for retry.
      db.prepare('UPDATE project SET inherit=0 WHERE id=?').run(id);
      writes++;
    },
    finishBatch() { selectFuture = false; writes++; },
    read({ offset, projectId, sessionOffset, showInvalid, revision }) {
      if (revision === String(writes)) return { unchanged: true, done };
      const where = showInvalid ? '' : 'WHERE invalid=0';
      const projects = db.prepare(`SELECT * FROM project ${where} ORDER BY rowid LIMIT ? OFFSET ?`).all(PROJECT_PAGE + 1, offset);
      const more = projects.length > PROJECT_PAGE;
      if (more) projects.pop();
      const focus = (projectId && getProject.get(projectId)) || projects.find(p => !p.invalid) || projects[0];
      const detached = focus && !projects.some(p => p.id === focus.id) ? focus : null;
      for (const p of detached ? [...projects, detached] : projects) {
        Object.assign(p, db.prepare('SELECT count(*) AS sessionTotal,coalesce(sum(pick),0) AS chosen,count(*)-coalesce(sum(imported),0) AS available FROM session WHERE project=?').get(p.id));
        const start = p.id === projectId ? sessionOffset : 0;
        const sessions = p.id === focus?.id ? listSessions.all(p.id, SESSION_PAGE + 1, start) : [];
        p.moreSessions = sessions.length > SESSION_PAGE;
        if (p.moreSessions) sessions.pop();
        p.sessions = sessions;
        p.sessionOffset = start;
      }
      updateTotals();
      const total = showInvalid ? db.prepare('SELECT count(*) AS n FROM project').get().n : totals.eligible;
      return { ...totals, bulk: selectFuture || Boolean(totals.bulk), total, selectFuture, detached, projects, more, focus: focus?.id, done, error, current, revision: String(writes), projectPageSize: PROJECT_PAGE, sessionPageSize: SESSION_PAGE };
    },
    isSelected(project, id) { return !!db.prepare('SELECT 1 FROM session WHERE project=? AND id=? AND pick=1').get(project,id); },
    project(id) { return getProject.get(id); },
    close() { controller.abort(); db.close(); },
  };
}

// Each source owns its selections. Merge ordered cursors only for the visible window.
function* mergeOrdered(iterators, compare) {
  const pending = iterators.map(iterator => ({ iterator, head: iterator.next() }));
  try {
    while (true) {
      let first;
      for (const entry of pending) {
        if (!entry.head.done && (!first || compare(entry.head.value, first.head.value) < 0)) first = entry;
      }
      if (!first) return;
      yield first.head.value;
      first.head = first.iterator.next();
    }
  } finally {
    for (const entry of pending) entry.iterator.return?.();
  }
}

export function mergedWindow(entries, { offset = 0, feedOffset = 0, feedUnit, showInvalid = false, anchor = '' }) {
  const projects = [], feed = [];
  let total = 0, feedTotal = 0, eligible = 0, chosen = 0, full = 0, available = 0, anchorStart;
  // One layout unit per group heading, two per session.
  let totalUnits = 0, startUnit = 0, anchorUnit;
  const catalogs = new Map(entries.map(entry => [entry.source.id, entry.catalog]));
  function flush(group) {
    if (!group) return;
    const start = feedTotal;
    group.start = start;
    group.startUnit = totalUnits;
    totalUnits += 1 + 2 * group.count;
    if (feedUnit != null && !feed.length) {
      const within = Math.min(1 + 2 * group.count, Math.max(0, feedUnit - group.startUnit));
      feedOffset = start + Math.ceil(within / 2);
    }
    if (start < feedOffset) startUnit = group.startUnit + Math.min(totalUnits - group.startUnit, (feedOffset - start) * 2 - 1);
    if (group.path === anchor) anchorUnit = group.startUnit;
    if (group.path === anchor) anchorStart = start;
    if (total >= offset && projects.length < PROJECT_PAGE) projects.push(group);
    total++;
    eligible += Number(!group.invalid && group.available > 0);
    chosen += Number(group.selected);
    full += Number(group.selected && group.full);
    if (!group.invalid) available += group.available;
    feedTotal += 1 + group.count;
    if (feed.length >= SESSION_PAGE || feedTotal <= feedOffset) return;
    if (start >= feedOffset) feed.push({ header: true, group });
    const skip = Math.max(0, feedOffset - start - 1);
    const members = group.members;
    if (!group.count || feed.length >= SESSION_PAGE) return;
    let cutoff = Number.MAX_SAFE_INTEGER;
    let ignored = skip;
    if (members.length > 1) {
      ignored = 0;
      // Seek across the source indexes without fetching the skipped summaries into JavaScript.
      if (skip >= SESSION_PAGE) {
        const newer = time => members.reduce((n,m) => n + catalogs.get(m.source).newerCount(m.project,time),0);
        let lo = -8640000000000000, hi = 8640000000000000;
        while (lo < hi) {
          const mid = Math.floor(lo / 2 + hi / 2);
          if (newer(mid) <= skip) hi = mid;
          else lo = mid + 1;
        }
        cutoff = lo;
        ignored = newer(cutoff);
      }
    }
    const streams = members.map(m => catalogs.get(m.source).sessionsForView(m.source, m.project, members.length === 1 ? skip : 0, cutoff));
    for (const session of mergeOrdered(streams, (a,b) => b.time - a.time)) {
      if (ignored++ < skip) continue;
      feed.push({ ...session, path: group.path, invalid: group.invalid });
      if (feed.length >= SESSION_PAGE) break;
    }
  }
  let group;
  for (const p of mergeOrdered(entries.map(e => e.catalog.projectsForView(e.source.id, showInvalid)),
    (a,b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))) {
    if (group?.path !== p.path) {
      flush(group);
      group = { path: p.path, title: p.title, invalid: Boolean(p.invalid), members: [],
        available: 0, count: 0, chosen: 0, selected: false, full: true };
    }
    group.members.push({ source: p.source, project: p.id, error: p.error });
    group.count += p.count;
    group.available += p.available;
    group.chosen += p.chosen;
    group.selected ||= p.chosen > 0;
    group.full &&= p.chosen === p.available;
  }
  flush(group);
  return { projects, feed, total, feedTotal, startUnit, totalUnits, anchorUnit, eligible, chosen, full, available, anchorStart, offset, feedOffset };
}
