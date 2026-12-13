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
    CREATE TABLE session (project TEXT, id TEXT, title TEXT, updatedAt, sort_time INTEGER, pick INTEGER DEFAULT 0, imported INTEGER DEFAULT 0, importedId TEXT, UNIQUE(project,id));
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
  const addSession = db.prepare('INSERT OR IGNORE INTO session VALUES(?,?,?,?,?,?,?,?)');
  const listSessions = db.prepare('SELECT id,title,updatedAt,pick,imported FROM session WHERE project=? ORDER BY rowid LIMIT ? OFFSET ?');
  let totalsRevision = -1;
  let totals;
  let selectFuture = false;
  let done = false, error = '', current = '', writes = 0;

  const historyPaths = new Set();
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
      const invalid = !!p.invalid && !historyPaths.has(p.path);
      addProject.run(p.id, p.title, p.path ?? '', Number(invalid), Number(p.existing), Number(!invalid && (choice?.inherit ?? p.initialPick ?? selectFuture)));
      record = getProject.get(current);
    }
    if (raw) {
      const session = summarize(raw);
      if (session) {
        const time = typeof session.updatedAt === 'number' ? session.updatedAt : Date.parse(session.updatedAt);
        addSession.run(current, session.id, session.title.slice(0, 512), session.updatedAt, Number.isFinite(time) ? -time : 0,
          session.importedId ? 0 : record.inherit, Number(!!session.importedId), session.importedId ?? null);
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
      if (!record) continue;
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
    sessionsForView(source, project, cursor, backwards, hideImported) {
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
      return db.prepare(`SELECT id,title,updatedAt,pick,imported,importedId,-sort_time AS time,? AS source,project
        FROM session WHERE project=? ${hideImported ? 'AND imported=0' : ''} ${boundary} ORDER BY sort_time ${order},id ${order}`).iterate(...args);
    },
    allowHistory(path, enabled) {
      if (enabled) historyPaths.add(path);
      else {
        historyPaths.delete(path);
        this.select({ group: path, checked: false });
      }
      db.prepare('UPDATE project SET invalid=? WHERE path=?').run(Number(!enabled), path);
      writes++;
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
      if (project != null) return db.prepare('SELECT rowid AS cursor,id,-sort_time AS time FROM session WHERE project=? AND pick=1 AND rowid>? ORDER BY rowid LIMIT 40').all(project, after);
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
      group = { path:p.path, title:p.title, invalid:true, members:[], available:0, pending:0,
        count:0, chosen:0, selected:false, full:true };
    }
    group.members.push({ source:p.source, project:p.id, error:p.error, invalid:!!p.invalid });
    group.count += p.count;
    group.pending += p.available;
    if (p.invalid) continue;
    group.invalid = false;
    group.available += p.available;
    group.chosen += p.chosen;
    group.selected ||= p.chosen > 0;
    group.full &&= p.chosen === p.available;
  }
  if (group) yield group;
}

// Build the directory index once per scan/selection revision. A destination can
// own sources on different cursor pages and need not have sessions of its own.
export function projectTree(entries, choices, showInvalid) {
  const plans = new Map(entries.map(entry => [entry.source.id, entry.plans]));
  const roots = new Map();
  for (const group of projectGroups(entries, showInvalid, null, false)) {
    const plan = plans.get(group.members[0].source)?.get(group.path);
    const path = choices.get(group.path) ?? plan?.target ?? group.path;
    let root = roots.get(path);
    if (!root) {
      root = { path, children: [], available:0, chosen:0, count:0 };
      roots.set(path, root);
    }
    root.children.push({ ...group, plan });
    if (!group.invalid) {
      root.available += group.available;
      root.chosen += group.chosen;
    }
    root.count += group.count;
  }
  const summary = { eligible:0, chosen:0, full:0, available:0 };
  const ordered = [...roots.values()].sort((a,b) => compareText(a.path,b.path));
  for (const root of ordered) {
    root.selected = root.chosen > 0;
    root.full = root.selected && root.chosen === root.available;
    summary.eligible += Number(root.available > 0);
    summary.chosen += Number(root.selected);
    summary.full += Number(root.full);
    summary.available += root.available;
    const own = root.children.findIndex(child => child.path === root.path);
    if (own > 0) root.children.unshift(...root.children.splice(own, 1));
  }

  function window(collapsed) {
    const rows = [];
    const positions = new Map();
    for (const root of ordered) {
      const { children, ...parent } = root;
      const first = children[0];
      const branch = children.length > 1 || first.path !== root.path;
      positions.set(root.path, rows.length);
      const cursor = { path:root.path };
      if (!branch) {
        rows.push({ ...first, cursor });
        continue;
      }
      rows.push({ ...parent, cursor, directories:children.length });
      if (!collapsed.has(root.path)) {
        for (const child of children) {
          rows.push({ ...child, parent:root.path, cursor:{path:root.path, directory:child.path} });
        }
      }
    }
    return cursor => {
      let start = positions.get(cursor?.path) ?? 0;
      if (cursor?.directory && !collapsed.has(cursor.path)) {
        const index = roots.get(cursor.path)?.children.findIndex(child => child.path === cursor.directory);
        if (index >= 0) start += index + 1;
      }
      const from = Math.max(0, start - PROJECT_PAGE / 2);
      const end = start + PROJECT_PAGE;
      return { rows:rows.slice(from,end), before:from > 0, after:end < rows.length };
    };
  }
  // Seek in the same destination order as the project pane. Collapsing a
  // branch only changes its directory rows, never the session feed.
  function* sessionGroups(cursor, backwards, hideImported) {
    let low = 0, high = ordered.length;
    if (cursor) {
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (compareText(ordered[mid].path, cursor.path) < 0) low = mid + 1;
        else high = mid;
      }
      if (backwards && ordered[low]?.path !== cursor.path) low--;
    }
    for (let i = low; i >= 0 && i < ordered.length; i += backwards ? -1 : 1) {
      const { path, count, children } = ordered[i];
      const title = children[0].path === path ? children[0].title : path.split(/[\\/]/).pop() || path;
      const members = children.flatMap(child => child.members.map(member => ({
        ...member, path:child.path,
      })));
      const visible = hideImported ? children.reduce((n, child) => n + child.pending, 0) : count;
      if (hideImported && !visible && !members.some(m => m.error)) continue;
      yield { path, title, count:visible, members };
    }
  }
  return { summary, window, sessionGroups };
}

export function selectionSummary(entries) {
  return projectTree(entries, new Map(), false).summary;
}

function compareSession(a,b) {
  return b.time - a.time || compareText(a.id,b.id) ||
    compareText(a.source,b.source) || compareText(a.project,b.project);
}

function* seekRows(entries, pane, showInvalid, cursor, backwards, tree, hideImported) {
  const catalogs = new Map(entries.map(e => [e.source.id,e.catalog]));
  const groups = tree ? tree.sessionGroups(cursor, backwards, hideImported) : projectGroups(entries, showInvalid, cursor, backwards);
  for (const group of groups) {
    const atCursor = group.path === cursor?.path;
    const header = {path:group.path};
    if (pane === 'projects') {
      if (!backwards || !atCursor) yield {...group, cursor:header};
      continue;
    }
    const atSession = atCursor && cursor.id !== undefined;
    if (backwards && atCursor && !atSession) continue;
    if (!backwards && !atSession) yield {header:true, group, cursor:header};
    const streams = group.members.map(function* (member) {
      const rows = catalogs.get(member.source).sessionsForView(
        member.source, member.project, atSession ? cursor : null, backwards, hideImported);
      for (const row of rows) yield { ...row, path:member.path, invalid:member.invalid };
    });
    for (const row of mergeOrdered(streams, (a,b) => backwards ? compareSession(b,a) : compareSession(a,b))) {
      const {source,project,id,time} = row;
      yield {...row, cursor:{path:group.path,source,project,id,time}};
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

export function cursorWindow(entries, { pane, showInvalid, cursor, tree, hideImported }) {
  if (pane === 'sessions') tree ??= projectTree(entries, new Map(), showInvalid);
  const size = pane === 'projects' ? PROJECT_PAGE : SESSION_PAGE;
  const before = takeWindow(cursor ? seekRows(entries,pane,showInvalid,cursor,true,tree,hideImported) : [], size / 2);
  const after = takeWindow(seekRows(entries,pane,showInvalid,cursor,false,tree,hideImported), size);
  return {rows:before.items.reverse().concat(after.items), before:before.more, after:after.more};
}
