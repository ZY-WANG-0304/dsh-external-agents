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
    CREATE TABLE session (project TEXT, id TEXT, title TEXT, updatedAt, sort_time INTEGER, pick INTEGER DEFAULT 0, imported INTEGER DEFAULT 0, UNIQUE(project,id));
    CREATE TABLE project_count(project TEXT PRIMARY KEY, n INTEGER DEFAULT 0, chosen INTEGER DEFAULT 0, imported INTEGER DEFAULT 0);
    CREATE TRIGGER project_count_init AFTER INSERT ON project BEGIN
      INSERT INTO project_count(project) VALUES(new.id); END;
    CREATE TRIGGER session_count_insert AFTER INSERT ON session BEGIN
      UPDATE project_count SET n=n+1,chosen=chosen+new.pick,imported=imported+new.imported WHERE project=new.project; END;
    CREATE TRIGGER session_count_update AFTER UPDATE OF pick,imported ON session BEGIN
      UPDATE project_count SET chosen=chosen+new.pick-old.pick,imported=imported+new.imported-old.imported WHERE project=new.project; END;
    CREATE INDEX project_path ON project(path,id);
    CREATE TABLE group_choice(path TEXT PRIMARY KEY, inherit INTEGER);
    CREATE INDEX session_seek ON session(project,sort_time,id);
    CREATE INDEX visible_project_path ON project(path,id) WHERE invalid=0;`);
  const getProject = db.prepare('SELECT * FROM project WHERE id=?');
  const addProject = db.prepare('INSERT INTO project VALUES(?,?,?,?,?,NULL,?)');
  const addSession = db.prepare('INSERT OR IGNORE INTO session VALUES(?,?,?,?,?,?,0)');
  const listSessions = db.prepare('SELECT id,title,updatedAt,pick,imported FROM session WHERE project=? ORDER BY rowid LIMIT ? OFFSET ?');
  let totalsRevision = -1;
  let totals;
  let selectFuture = false;
  let done = false, error = '', current = '', writes = 0;

  const skippedProjects = new Set();
  async function emit(project, raw) {
    signal.throwIfAborted();
    if (skippedProjects.has(project.id)) return;
    current = project.id;
    let record = getProject.get(current);
    if (!record) {
      const p = await describe(project);
      signal.throwIfAborted();
      if (!p) {
        if (skippedProjects.size >= 256) skippedProjects.delete(skippedProjects.values().next().value);
        skippedProjects.add(project.id);
        return;
      }
      const choice = db.prepare('SELECT inherit FROM group_choice WHERE path=?').get(p.path ?? '');
      addProject.run(p.id, p.title, p.path ?? '', Number(p.invalid), Number(p.existing), Number(!p.invalid && (choice?.inherit ?? selectFuture)));
      record = getProject.get(current);
    }
    if (raw) {
      const session = summarize(raw);
      if (session) {
        const time = typeof session.updatedAt === 'number' ? session.updatedAt : Date.parse(session.updatedAt);
        addSession.run(current, session.id, session.title.slice(0, 512), session.updatedAt, Number.isFinite(time) ? -time : 0, record.inherit);
      }
    }
    if (++writes % 40 === 0) await yieldTurn();
  }

  async function scan() {
    const importer = source.importer;
    if (importer.scan) return importer.scan({ signal, emit });
    for (const project of await importer.listProjects({ signal })) {
      await emit(project);
      const record = getProject.get(project.id);
      if (!record || record.invalid) continue;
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
    projectsForView(source, showInvalid, cursor, backwards) {
      const where = [];
      if (!showInvalid) where.push('p.invalid=0');
      if (cursor) where.push(backwards ? 'p.path<=?' : 'p.path>=?');
      const order = backwards ? 'DESC' : 'ASC';
      return db.prepare(`SELECT ? AS source,p.*,c.n AS count,c.chosen,c.n-c.imported AS available
        FROM project p JOIN project_count c ON c.project=p.id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY p.path ${order},p.id ASC`).iterate(source, ...(cursor ? [cursor.path] : []));
    },
    sessionsForView(source, project, cursor, backwards) {
      const args = [source, project];
      let boundary = '';
      if (cursor) {
        // Break ties across independent SQLite files using the source and project IDs.
        const tie = compareText(source, cursor.source) || compareText(project, cursor.project);
        const inclusive = backwards ? tie < 0 : tie >= 0;
        const op = (backwards ? '<' : '>') + (inclusive ? '=' : '');
        boundary = `AND (sort_time,id) ${op} (?,?)`;
        args.push(-cursor.time, cursor.id);
      }
      const order = backwards ? 'DESC' : 'ASC';
      return db.prepare(`SELECT id,title,updatedAt,pick,imported,-sort_time AS time,? AS source,project
        FROM session WHERE project=? ${boundary} ORDER BY sort_time ${order},id ${order}`).iterate(...args);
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

function compareText(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function* projectGroups(entries, showInvalid, cursor, backwards) {
  const streams = entries.map(e => e.catalog.projectsForView(e.source.id, showInvalid, cursor, backwards));
  const sign = backwards ? -1 : 1;
  let group;
  for (const p of mergeOrdered(streams, (a,b) => sign * compareText(a.path,b.path) || compareText(a.source,b.source))) {
    if (group?.path !== p.path) {
      if (group) yield group;
      group = { path:p.path, title:p.title, invalid:!!p.invalid, members:[], available:0,
        count:0, chosen:0, selected:false, full:true };
    }
    group.members.push({ source:p.source, project:p.id, error:p.error });
    group.count += p.count;
    group.available += p.available;
    group.chosen += p.chosen;
    group.selected ||= p.chosen > 0;
    group.full &&= p.chosen === p.available;
  }
  if (group) yield group;
}

// Aggregate only when the catalog revision changes, independently of scroll requests.
export function selectionSummary(entries) {
  let eligible = 0, chosen = 0, full = 0, available = 0;
  for (const g of projectGroups(entries, false, null, false)) {
    eligible += Number(g.available > 0);
    chosen += Number(g.selected);
    full += Number(g.selected && g.full);
    available += g.available;
  }
  return {eligible, chosen, full, available};
}

function compareSession(a,b) {
  return b.time - a.time || compareText(a.id,b.id) ||
    compareText(a.source,b.source) || compareText(a.project,b.project);
}

function* seekRows(entries, pane, showInvalid, cursor, backwards) {
  const catalogs = new Map(entries.map(e => [e.source.id,e.catalog]));
  for (const group of projectGroups(entries, showInvalid, cursor, backwards)) {
    const atCursor = group.path === cursor?.path;
    const header = {path:group.path};
    if (pane === 'projects') {
      if (!backwards || !atCursor) yield {...group, cursor:header};
      continue;
    }
    const atSession = atCursor && cursor.id !== undefined;
    if (backwards && atCursor && !atSession) continue;
    if (!backwards && !atSession) yield {header:true, group, cursor:header};
    const streams = group.members.map(m => catalogs.get(m.source).sessionsForView(
      m.source, m.project, atSession ? cursor : null, backwards));
    for (const row of mergeOrdered(streams, (a,b) => backwards ? compareSession(b,a) : compareSession(a,b))) {
      const {source,project,id,time} = row;
      yield {...row, path:group.path, invalid:group.invalid, cursor:{path:group.path,source,project,id,time}};
    }
    if (backwards) yield {header:true, group, cursor:header};
  }
}

function takeWindow(rows, limit) {
  const items = [];
  for (const row of rows) {
    if (items.length === limit) return {items, more:true};
    items.push(row);
  }
  return {items, more:false};
}

export function cursorWindow(entries, { pane, showInvalid, cursor }) {
  const size = pane === 'projects' ? PROJECT_PAGE : SESSION_PAGE;
  const before = takeWindow(cursor ? seekRows(entries,pane,showInvalid,cursor,true) : [], size / 2);
  const after = takeWindow(seekRows(entries,pane,showInvalid,cursor,false), size);
  return {rows:before.items.reverse().concat(after.items), before:before.more, after:after.more};
}
