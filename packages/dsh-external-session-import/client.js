window.__ModuleLoader__.load({
  id: 'dsh-external-session-import',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useId, useRef, useState } = require('react');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    const {
      Button,
      IconCheckOutlineRegular,
      IconChevronLeftOutlineRegular,
      IconChevronRightOutlineRegular,
      IconCloseOutlineRegular,
      IconDownloadOutlineRegular,
      MenuItemButton,
      Modal,
      PathLabel,
      Tag,
    } = require('@deepseek-ai/dsh-client-ui-primitives');
    const API = 'api/dsh-external-agents/session-import';
    const OPEN_IMPORT_EVENT = 'dsh-external-agents:open-session-import';

    async function request(path, { params, body, signal }) {
      const url = new URL(`${API}/${path}`, document.baseURI);
      if (params) url.search = new URLSearchParams(params);
      const response = await fetch(url, {
        signal,
        credentials: 'same-origin',
        ...(body ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        } : {}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || response.statusText);
        error.code = data.code;
        throw error;
      }
      return data;
    }

    const css = [
      '.dsh-import-modal.dsh-import-modal{width:min(1040px,100%);height:min(660px,calc(100dvh - 48px));padding:0;gap:0;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
      '.dsh-import-content{box-sizing:border-box;height:100%;display:flex;flex-direction:column;font-family:var(--dsw-font-family,inherit);color:var(--dsw-alias-label-primary)}',
      '.dsh-import-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex:none;padding:18px 16px 14px 24px;border-bottom:0.5px solid var(--dsw-alias-border-l3)}',
      '.dsh-import-header-copy{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.dsh-import-header h2{margin:0;font-size:16px;line-height:24px;font-weight:510;color:var(--dsw-alias-label-primary)}',
      '.dsh-import-header p{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-import-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dsh-import-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-import-close:disabled{cursor:not-allowed;opacity:.4}',
      '.dsh-import-columns{display:grid;grid-template-columns:204px minmax(0,36%) minmax(0,1fr);flex:1 1 0;min-height:0;overflow:hidden}',
      '.dsh-import-list{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden}',
      '.dsh-import-list + .dsh-import-list{border-inline-start:0.5px solid var(--dsw-alias-border-l3)}',
      '.dsh-import-provider-list{background:var(--dsw-alias-bg-layer-1)}',
      '.dsh-import-list-heading{display:flex;align-items:center;gap:8px;height:44px;padding:0 16px;box-sizing:border-box;flex:none;border-bottom:0.5px solid var(--dsw-alias-border-l3);font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.dsh-import-list-heading label{display:inline-flex;align-items:center;gap:8px;cursor:pointer;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;font-weight:500}',
      '.dsh-import-items{flex:1 1 0;min-height:0;overflow-y:auto;padding:8px}',
      '.dsh-import-provider-list .dsh-import-items{display:flex;flex-direction:column;gap:2px;padding:8px}',
      '.dsh-import-project-list .dsh-import-items,.dsh-import-session-list .dsh-import-items{display:flex;flex-direction:column;gap:2px}',
      '.dsh-import-checkbox{flex:none;width:15px;height:15px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
      '.dsh-import-checkbox:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dsh-import-checkbox:disabled{cursor:default;opacity:.45}',
      '.dsh-import-provider-row{display:flex;align-items:center;gap:8px;min-height:34px;padding:4px 8px;border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary);transition:background-color .12s ease,color .12s ease}',
      '.dsh-import-provider-row:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-import-provider-row.is-focused,.dsh-import-provider-row.is-focused:hover{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary)}',
      '.dsh-import-provider-row[data-failed]{box-shadow:inset 2px 0 0 var(--dsw-alias-state-error-primary)}',
      '.dsh-import-provider-check{display:inline-flex;align-items:center;justify-content:center;cursor:pointer}',
      '.dsh-import-provider{display:flex;align-items:center;justify-content:space-between;gap:6px;flex:1 1 0;min-width:0;padding:2px 0;border:none;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:20px;font-weight:500;text-align:left;cursor:pointer}',
      '.dsh-import-provider:disabled{cursor:not-allowed;opacity:.5}',
      '.dsh-import-provider-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-import-count{flex:none;min-width:18px;height:18px;padding:0 5px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;line-height:16px;font-weight:500;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.dsh-import-project{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-radius:var(--dsw-radius-md);transition:background-color .12s ease}',
      '.dsh-import-project:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-import-project.is-focused,.dsh-import-project.is-focused:hover{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
      '.dsh-import-project[data-failed]{box-shadow:inset 2px 0 0 var(--dsw-alias-state-error-primary)}',
      '.dsh-import-project-check{display:inline-flex;align-items:center;justify-content:center;padding:2px 0;cursor:pointer}',
      '.dsh-import-project-btn{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:2px;padding:0;border:none;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.dsh-import-project-btn:disabled{cursor:default}',
      '.dsh-import-project-title{display:flex;align-items:center;gap:6px;min-width:0}',
      '.dsh-import-project-title strong{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-import-chevron{flex:none;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-import-project-path{display:block;min-width:0;max-width:100%;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-import-meta{display:block;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-import-heading-actions{margin-left:auto;display:inline-flex;align-items:center;gap:6px;flex:none}',
      '.dsh-import-sessions{display:flex;flex-direction:column;gap:2px}',
      '.dsh-import-row{display:flex;align-items:center;gap:10px;min-height:48px;padding:8px 10px;border-radius:var(--dsw-radius-md);transition:background-color .12s ease}',
      '.dsh-import-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-import-child[data-failed]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-state-error-primary)}',
      '.dsh-import-row label{display:flex;align-items:flex-start;gap:10px;flex:1 1 0;min-width:0;cursor:pointer}',
      '.dsh-import-row input.dsh-import-checkbox{margin-top:3px}',
      '.dsh-import-session{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 0;overflow-wrap:anywhere}',
      '.dsh-import-session-title{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.dsh-import-session small,.dsh-import-result{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-import-check{flex:none;margin-top:2px;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-state-success-primary)}',
      '.dsh-import-row-actions{display:inline-flex;align-items:center;gap:6px;flex:none}',
      '.dsh-import-fail-btn{display:inline-flex;align-items:center;gap:4px;border:none;border-radius:999px;padding:2px 9px;font:inherit;font-size:12px;line-height:18px;font-weight:500;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary);cursor:pointer}',
      '.dsh-import-fail-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 16%,transparent)}',
      '.dsh-import-fail-btn:disabled{cursor:not-allowed;opacity:.5}',
      '.dsh-import-banner{margin:0;padding:8px 16px;font-size:12px;line-height:18px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);border-bottom:0.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 20%,transparent)}',
      '.dsh-import-placeholder{margin:0;padding:24px 12px;text-align:center;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-import-more{display:flex;flex-direction:column;align-items:center;gap:4px;padding:12px 8px}',
      '.dsh-import-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none;padding:14px 24px;border-top:0.5px solid var(--dsw-alias-border-l3)}',
      '.dsh-import-summary{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-import-footer-actions{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none}',
      '.dsh-import-footer-actions button{white-space:nowrap}',
      '.dsh-import-error,.dsh-import-session .dsh-import-error{color:var(--dsw-alias-state-error-primary)}',
      '.dsh-import-back{display:none}',
      '.dsh-import-heading-spacer{margin-left:auto}',
      '@media(max-width:860px){.dsh-import-columns{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}.dsh-import-list+.dsh-import-list{border-inline-start:0}.dsh-import-provider-list>.dsh-import-list-heading{display:none}.dsh-import-provider-list .dsh-import-items{flex-direction:row;overflow-x:auto;padding:8px 12px;border-bottom:0.5px solid var(--dsw-alias-border-l3)}.dsh-import-provider-row{flex:none}.dsh-import-columns[data-detail=true] .dsh-import-project-list,.dsh-import-columns[data-detail=false] .dsh-import-session-list{display:none}.dsh-import-back{display:inline-flex;flex:none}}',
      '@media(max-width:520px){.dsh-import-header{padding:14px 12px 12px 16px}.dsh-import-footer{flex-wrap:wrap;padding:12px 16px}.dsh-import-summary{width:100%}.dsh-import-row{flex-wrap:wrap}}',
    ].join('');

    function ImportDialog({ initialSourceId, openSession, openWorkspace, close }) {
      const heading = useId();
      const [sources, setSources] = useState([]);
      const sourcesRef = useRef(sources);
      sourcesRef.current = sources;
      const [source, setSource] = useState('');
      const [focusedId, setFocusedId] = useState(null);
      const [showDetails, setShowDetails] = useState(false);
      const [failedOnly, setFailedOnly] = useState(false);
      const [locateFailure, setLocateFailure] = useState(0);
      const sessionList = useRef(null);
      const allSourcesCheckbox = useRef(null);
      const allProjectsCheckbox = useRef(null);
      const [loading, setLoading] = useState('sources');
      const [error, setError] = useState('');
      const [progress, setProgress] = useState('');
      const work = useRef(null);
      const isChinese = document.documentElement.lang.toLowerCase().startsWith('zh');
      const t = (en, zh) => isChinese ? zh : en;

      async function run(kind, action) {
        work.current?.abort();
        const controller = new AbortController();
        work.current = controller;
        setLoading(kind);
        setError('');
        try {
          await action(controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) setError(error.message);
        } finally {
          if (work.current === controller && !controller.signal.aborted) setLoading('');
        }
      }

      function updateSource(sourceId, update) {
        setSources((previous) => previous.map((item) => item.id === sourceId ? update(item) : item));
      }

      function updateProject(sourceId, projectId, update) {
        updateSource(sourceId, (item) => ({
          ...item,
          projects: item.projects.map((project) => project.id === projectId ? update(project) : project),
        }));
      }

      function normalizeProjects(list) {
        return list.map((project) => ({
          ...project, sessions: [], cursor: null, loaded: false,
          mode: null, selection: new Set(), results: new Map(),
        }));
      }

      async function ensureProjects(sourceId, signal) {
        const existing = sourcesRef.current.find((item) => item.id === sourceId);
        if (existing?.projectsLoaded) return existing.projects;
        const data = await request('projects', { params: { source: sourceId }, signal });
        signal.throwIfAborted();
        const normalized = normalizeProjects(data.projects);
        updateSource(sourceId, (item) => ({
          ...item, projects: normalized, projectsLoaded: true, projectsError: undefined,
        }));
        return normalized;
      }

      function focusSource(sourceId) {
        work.current?.abort();
        setLoading('');
        const existing = sourcesRef.current.find((item) => item.id === sourceId);
        setSource(sourceId);
        setShowDetails(false);
        if (existing?.projectsLoaded) {
          const first = existing.projects.find((project) => !project.invalid) ?? existing.projects[0];
          setFocusedId(first?.id ?? null);
          if (first && !first.invalid && !first.loaded) {
            void run(first.id, (signal) => fetchPage(sourceId, first.id, null, signal));
          }
          return;
        }
        setFocusedId(null);
        void run('projects', async (signal) => {
          const loaded = await ensureProjects(sourceId, signal);
          const first = loaded.find((project) => !project.invalid) ?? loaded[0];
          if (!first) return;
          setFocusedId(first.id);
          if (!first.invalid) await fetchPage(sourceId, first.id, null, signal);
        });
      }

      useEffect(() => {
        void run('sources', async (signal) => {
          const data = await request('sources', { signal });
          signal.throwIfAborted();
          const initial = data.sources.map((item) => ({
            ...item, projects: [], projectsLoaded: false,
          }));
          setSources(initial);
          sourcesRef.current = initial;
          if (!initial.length) return;
          const matched = initialSourceId
            ? initial.find((item) => item.id === initialSourceId)
            : null;
          const firstSource = matched ? matched.id : initial[0].id;
          setSource(firstSource);
          const loaded = await ensureProjects(firstSource, signal);
          const first = loaded.find((project) => !project.invalid) ?? loaded[0];
          if (!first) return;
          setFocusedId(first.id);
          if (!first.invalid) await fetchPage(firstSource, first.id, null, signal);
        });
        return () => work.current?.abort();
      }, [initialSourceId]);

      async function readPage(id, cursor, signal, sourceId = source) {
        const params = { source: sourceId, projectId: id, ...(cursor ? { cursor } : {}) };
        const data = await request('sessions', { params, signal });
        signal.throwIfAborted();
        return data;
      }

      function mergeSessions(previous, sessions) {
        const merged = new Map(previous.map((session) => [session.id, session]));
        for (const session of sessions) merged.set(session.id, session);
        return [...merged.values()];
      }

      async function fetchPage(sourceId, projectId, cursor, signal) {
        const data = await readPage(projectId, cursor, signal, sourceId);
        updateProject(sourceId, projectId, (current) => ({
          ...current, sessions: mergeSessions(current.sessions, data.sessions),
          cursor: data.cursor, loaded: true,
        }));
      }

      function loadPage(sourceId, project, cursor) {
        return run(project.id, (signal) => fetchPage(sourceId, project.id, cursor, signal));
      }

      function focusProject(sourceId, project) {
        if (loading) return;
        setSource(sourceId);
        setFocusedId(project.id);
        setShowDetails(true);
        if (!project.loaded && !project.invalid) void loadPage(sourceId, project, null);
      }

      async function selectProjectsForSource(sourceId, targets, signal) {
        for (const project of targets) {
          if (project.invalid || project.mode) continue;
          try {
            const data = project.loaded ? project : await readPage(project.id, null, signal, sourceId);
            const selection = new Set(data.sessions.filter(({ id }) => !project.results.get(id)?.sessionId).map(({ id }) => id));
            updateProject(sourceId, project.id, (current) => ({
              ...current, sessions: data.sessions, cursor: data.cursor, loaded: true,
              mode: selection.size ? 'custom' : 'workspace', selection, listError: undefined,
            }));
          } catch (error) {
            signal.throwIfAborted();
            updateProject(sourceId, project.id, (current) => ({ ...current, listError: describeError(error) }));
          }
        }
      }

      function toggleProjects(sourceId, targets, checked) {
        if (!checked) {
          const ids = new Set(targets.map(({ id }) => id));
          updateSource(sourceId, (item) => ({
            ...item,
            projects: item.projects.map((project) => ids.has(project.id)
              ? { ...project, mode: null, selection: new Set() } : project),
          }));
          return;
        }
        if (targets.length === 1) setFocusedId(targets[0].id);
        void run('select-projects', (signal) => selectProjectsForSource(sourceId, targets, signal));
      }

      function toggleSources(targetIds, checked) {
        if (!checked) {
          const idSet = new Set(targetIds);
          setSources((previous) => previous.map((item) => idSet.has(item.id) ? ({
            ...item,
            projects: item.projects.map((project) => ({ ...project, mode: null, selection: new Set() })),
          }) : item));
          return;
        }
        if (targetIds.length === 1) {
          setSource(targetIds[0]);
          setShowDetails(false);
        }
        void run('select-sources', async (signal) => {
          for (const sourceId of targetIds) {
            try {
              const loaded = await ensureProjects(sourceId, signal);
              const eligibleTargets = loaded.filter((project) => !project.invalid);
              if (targetIds.length === 1) {
                const first = eligibleTargets[0] ?? loaded[0];
                setFocusedId(first?.id ?? null);
              }
              await selectProjectsForSource(sourceId, eligibleTargets, signal);
            } catch (error) {
              signal.throwIfAborted();
              updateSource(sourceId, (item) => ({ ...item, projectsError: describeError(error) }));
            }
          }
        });
      }

      function toggleSessions(sourceId, project, sessionIds, checked) {
        updateProject(sourceId, project.id, (current) => {
          const selection = new Set(current.selection);
          for (const id of sessionIds) {
            if (checked) selection.add(id);
            else selection.delete(id);
          }
          const nextMode = selection.size
            ? 'custom'
            : current.mode === 'workspace'
              ? 'workspace'
              : null;
          return { ...current, mode: nextMode, selection };
        });
      }

      function describeError(error) {
        switch (error.code) {
          case 'empty-session':
            return t('This session has no text messages to import.', '这条会话没有可导入的文本消息。');
          case 'invalid-path':
            return t('The original directory is unavailable on this Harness host.', '来源目录在此 Harness 主机上不可用。');
          case 'workspace-mismatch':
            return t('The session belongs to a different directory.', '这条会话的工作目录与项目目录不同。');
          default:
            return error.message;
        }
      }

      const saving = loading === 'import';
      const activeSource = sources.find((item) => item.id === source);
      const projects = activeSource?.projects ?? [];
      const chosenInActive = projects.filter((project) => project.mode);
      const eligibleInActive = projects.filter((project) => !project.invalid);
      const allChosenInActive = eligibleInActive.length > 0 && chosenInActive.length === eligibleInActive.length;
      const focused = projects.find(({ id }) => id === focusedId);

      const allEntries = sources.flatMap((item) => item.projects.map((project) => ({ sourceId: item.id, sourceName: item.displayName, project })));
      const allChosenEntries = allEntries.filter(({ project }) => project.mode);
      const chosenSourcesCount = sources.filter((item) => item.projects.some((project) => project.mode)).length;
      const allSourcesSelected = sources.length > 0 && sources.every((item) => {
        if (!item.projectsLoaded) return false;
        const eligible = item.projects.filter((project) => !project.invalid);
        return eligible.length > 0 && eligible.every((project) => project.mode);
      });
      const someSourcesSelected = allChosenEntries.length > 0 && !allSourcesSelected;

      useEffect(() => {
        if (allSourcesCheckbox.current) allSourcesCheckbox.current.indeterminate = someSourcesSelected;
      }, [someSourcesSelected]);
      useEffect(() => {
        if (allProjectsCheckbox.current) allProjectsCheckbox.current.indeterminate = chosenInActive.length > 0 && !allChosenInActive;
      }, [chosenInActive.length, allChosenInActive]);

      function confirm() {
        const batch = allChosenEntries;
        void run('import', async (signal) => {
          for (const [index, { sourceId, sourceName, project }] of batch.entries()) {
            setProgress(t(`${sourceName} · Project ${index + 1} of ${batch.length} · ${project.title}`,
              `${sourceName} · 正在处理 ${index + 1} / ${batch.length} 个项目 · ${project.title}`));
            try {
              const { workspaceId, existing: reusedWorkspace } = await request('import/project', {
                body: { source: sourceId, projectId: project.id }, signal,
              });
              signal.throwIfAborted();
              updateProject(sourceId, project.id, (current) => ({ ...current, workspaceId, reusedWorkspace: current.reusedWorkspace ?? reusedWorkspace, importError: undefined }));
              const selected = project.sessions.filter(({ id }) => project.selection.has(id));
              const failed = new Set();
              for (const [sessionIndex, { id }] of selected.entries()) {
                setProgress(t(`${project.title} · Session ${sessionIndex + 1} of ${selected.length}`,
                  `${project.title} · 正在导入 ${sessionIndex + 1} / ${selected.length} 条会话`));
                let result;
                try {
                  result = await request('import', { body: { source: sourceId, sessionId: id, workspaceId }, signal });
                } catch (error) {
                  signal.throwIfAborted();
                  failed.add(id);
                  result = { error: describeError(error) };
                }
                signal.throwIfAborted();
                updateProject(sourceId, project.id, (current) => ({
                  ...current, results: new Map(current.results).set(id, result),
                }));
              }
              updateProject(sourceId, project.id, (current) => ({
                ...current,
                mode: failed.size ? 'custom' : null, selection: failed,
              }));
            } catch (error) {
              signal.throwIfAborted();
              updateProject(sourceId, project.id, (current) => ({ ...current, importError: describeError(error) }));
            }
          }
          setProgress('');
        });
      }

      const outcomes = allEntries.flatMap(({ project }) => [...project.results.values()]);
      const ready = allEntries.filter(({ project }) => project.workspaceId).length;
      const reused = allEntries.filter(({ project }) => project.workspaceId && project.reusedWorkspace).length;
      const grouped = outcomes.filter((result) => result.attached && result.existing).length;
      const imported = outcomes.filter((result) => result.sessionId && !result.existing).length;
      const existing = outcomes.filter((result) => result.existing && !result.attached).length;
      const failures = outcomes.filter((result) => result.error).length + allEntries.filter(({ project }) => project.importError).length;
      const failedEntries = allEntries.filter(({ project }) =>
        project.importError || [...project.results.values()].some((result) => result.error));
      const failedProjectsInActive = projects.filter((project) =>
        project.importError || [...project.results.values()].some((result) => result.error));
      const retryCount = allChosenEntries.reduce((total, { project }) => total + (project.importError ? 1 : project.selection.size), 0);

      function showFailure() {
        const index = failedEntries.findIndex(({ sourceId, project }) => sourceId === source && project.id === focusedId);
        const next = failedEntries[(index + 1) % failedEntries.length];
        if (!next) return;
        focusProject(next.sourceId, next.project);
        setLocateFailure((value) => value + 1);
      }

      useEffect(() => {
        if (!locateFailure) return;
        const failure =
          sessionList.current?.querySelector('[data-failed]') ||
          sessionList.current?.parentElement?.querySelector('[data-failed]');
        failure?.scrollIntoView({ block: 'nearest' });
        failure?.focus({ preventScroll: true });
      }, [locateFailure]);

      const retry = allChosenEntries.length > 0 && allChosenEntries.every(({ project }) => project.importError ||
        (project.mode === 'custom' && [...project.selection].every((id) => project.results.get(id)?.error)));
      const selectedCount = allChosenEntries.reduce((total, { project }) => total + project.selection.size, 0);
      const counts = [
        ready > 0 && t(`${ready} workspaces ready`, `${ready} 个工作区已就绪`),
        reused > 0 && t(`${reused} workspaces reused`, `${reused} 个工作区已复用`),
        imported > 0 && t(`${imported} sessions imported`, `${imported} 条会话已导入`),
        grouped > 0 && t(`${grouped} sessions grouped`, `${grouped} 条会话已归组`),
        existing > 0 && t(`${existing} sessions already present`, `${existing} 条会话已存在`),
      ].filter(Boolean);

      function formatDate(value) {
        const date = value == null ? null : new Date(value);
        return date && Number.isFinite(date.getTime())
          ? new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
            dateStyle: 'medium', timeStyle: 'short',
          }).format(date)
          : '';
      }

      function sessionActions(project) {
        const available = project.sessions.filter(({ id }) => !project.results.get(id)?.sessionId);
        const allLoadedSelected = available.length > 0 && available.every(({ id }) => project.selection.has(id));
        const selectedLoaded = available.filter(({ id }) => project.selection.has(id)).length;
        return h(Fragment, null,
          available.length ? h('label', null,
            h('input', {
              type: 'checkbox', className: 'dsh-import-checkbox', checked: allLoadedSelected, disabled: saving,
              ref: (node) => { if (node) node.indeterminate = selectedLoaded > 0 && !allLoadedSelected; },
              onChange: (event) => toggleSessions(source, project, available.map(({ id }) => id), event.target.checked),
            }),
            t('Sessions', '会话'),
          ) : h('span', null, t('Sessions', '会话')),
          available.length ? h('span', { className: 'dsh-import-result' },
            t(`Selected ${selectedLoaded}/${available.length}`, `已选 ${selectedLoaded}/${available.length}`)) : null,
          h('div', { className: 'dsh-import-heading-actions' },
            project.mode === 'workspace' ? h(Tag, { tone: 'info' },
              t('Workspace only', '仅工作区')) : null,
            !project.mode && !project.workspaceId ? h(Button, {
              variant: 'outline', size: 'sm', disabled: saving,
              onClick: () => updateProject(source, project.id, (current) => ({ ...current, mode: 'workspace' })),
            }, t('Import workspace only', '仅导入工作区')) : null,
            project.workspaceId ? h(Button, {
              variant: 'outline', size: 'sm', disabled: Boolean(loading),
              onClick: () => run('opening', () => openWorkspace(project.workspaceId)),
            }, t('Open workspace', '打开工作区')) : null,
          ),
        );
      }

      function renderSessions(project) {
        return h('div', { className: 'dsh-import-sessions', 'aria-busy': loading === project.id },
          project.sessions.map((session) => {
            const result = project.results.get(session.id);
            return h('div', { key: session.id, className: 'dsh-import-row dsh-import-child',
              'data-failed': result?.error ? '' : undefined, tabIndex: result?.error ? -1 : undefined },
              h('label', null,
                result?.sessionId ? h('span', { className: 'dsh-import-check', 'aria-hidden': true },
                  h(IconCheckOutlineRegular, { size: 15 })) : h('input', {
                  type: 'checkbox', className: 'dsh-import-checkbox', checked: project.selection.has(session.id) && !result?.sessionId,
                  disabled: saving || Boolean(result?.sessionId),
                  onChange: (event) => toggleSessions(source, project, [session.id], event.target.checked),
                }),
                h('span', { className: 'dsh-import-session' },
                  h('span', { className: 'dsh-import-session-title' }, session.title || t('Untitled session', '未命名会话')),
                  session.updatedAt ? h('small', null, formatDate(session.updatedAt)) : null,
                  result?.error ? h('small', { className: 'dsh-import-error' }, result.error) : null,
                ),
              ),
              result?.sessionId ? h('div', { className: 'dsh-import-row-actions' },
                h(Tag, {
                  tone: !result.existing ? 'success' : (result.attached ? 'info' : 'neutral'),
                }, result.existing ? (result.attached ? t('Grouped', '已归组') : t('Already imported', '已存在')) : t('Imported', '已导入')),
                h(Button, {
                  variant: 'outline', size: 'sm', disabled: saving, onClick: () => { openSession(result.sessionId); close(); },
                }, t('Open', '打开')),
              ) : null,
            );
          }),
          !project.sessions.length && project.loaded ? h('p', { className: 'dsh-import-placeholder' },
            t('This project has no sessions. You can still import its workspace.', '该项目暂无会话，仍可导入工作区。')) : null,
          project.cursor ? h('div', { className: 'dsh-import-more' }, h(Button, {
            variant: 'outline', size: 'sm', disabled: Boolean(loading), onClick: () => loadPage(source, project, project.cursor),
          }, t('Load more sessions', '加载更多会话')),
            h('small', { className: 'dsh-import-result' }, t('Select additional sessions after loading.', '新加载的会话需手动勾选。'))) : null,
          !project.loaded && loading !== project.id && !saving ? h('div', { className: 'dsh-import-more' }, h(Button, {
            variant: 'outline', size: 'sm', onClick: () => loadPage(source, project, null),
          }, t('Load sessions', '加载会话'))) : null,
        );
      }

      function renderProject(project) {
        const scope = project.mode === 'workspace' ? t('Workspace only', '仅工作区')
          : project.selection.size ? t(`${project.selection.size} sessions selected`, `已选 ${project.selection.size} 条会话`) : '';
        const errors = [...project.results.values()].filter((result) => result.error).length;
        const hasError = Boolean(project.importError || project.listError || errors);
        return h('div', {
          key: project.id,
          className: `dsh-import-project${focusedId === project.id ? ' is-focused' : ''}`,
          'data-failed': hasError ? '' : undefined,
        },
          h('label', { className: 'dsh-import-project-check' }, h('input', {
            type: 'checkbox', className: 'dsh-import-checkbox', checked: Boolean(project.mode), disabled: Boolean(loading) || project.invalid,
            'aria-label': t(`Select project ${project.title}`, `选择项目 ${project.title}`),
            onChange: (event) => toggleProjects(source, [project], event.target.checked),
          })),
          h('button', {
            type: 'button', className: 'dsh-import-project-btn', onClick: () => focusProject(source, project),
            'aria-pressed': focusedId === project.id, disabled: Boolean(loading),
          },
            h('span', { className: 'dsh-import-project-title' },
              h('strong', { title: project.title }, project.title),
              scope ? h(Tag, { tone: 'info' }, scope) : null,
              focusedId === project.id ? h(IconChevronRightOutlineRegular, { size: 14, className: 'dsh-import-chevron', 'aria-hidden': true }) : null),
            project.path ? h(PathLabel, { path: project.path, className: 'dsh-import-project-path' }) : null,
            project.invalid ? h('small', { className: 'dsh-import-meta dsh-import-error' }, t('Directory unavailable', '目录不可用')) : null,
            !project.invalid && (project.workspaceId || project.existing) ? h('small', { className: 'dsh-import-meta' },
              project.workspaceId ? t('Workspace ready', '工作区已就绪')
                : t('Existing workspace', '已有工作区')) : null,
            project.importError || project.listError ? h('small', { className: 'dsh-import-meta dsh-import-error' }, project.importError || project.listError) : null,
            errors ? h('small', { className: 'dsh-import-meta dsh-import-error' }, t(`${errors} failed`, `${errors} 条导入失败`)) : null,
          ),
        );
      }

      return h(Modal, {
        open: true,
        headless: true,
        title: t('Import external projects and sessions', '导入外部项目与会话'),
        className: 'dsh-import-modal',
        onClose() { if (!saving) close(); },
      }, h('div', { className: 'dsh-import-content' },
        h('header', { className: 'dsh-import-header' },
          h('div', { className: 'dsh-import-header-copy' },
            h('h2', { id: heading }, t('Import external projects and sessions', '导入外部项目与会话')),
            h('p', null, t('Existing workspaces are reused by directory.', '同目录的工作区会自动复用。'))),
          h('button', { type: 'button', className: 'dsh-import-close', 'aria-label': t('Close dialog', '关闭弹窗'),
            onClick: close, disabled: saving }, h(IconCloseOutlineRegular, { size: 16, 'aria-hidden': true }))),
        h('div', { className: 'dsh-import-columns', 'data-detail': showDetails },
          h('section', { className: 'dsh-import-list dsh-import-provider-list', 'aria-label': 'Provider' },
            h('div', { className: 'dsh-import-list-heading' },
              h('label', null, h('input', {
                ref: allSourcesCheckbox, type: 'checkbox', className: 'dsh-import-checkbox',
                'aria-label': t('Select all providers', '全选 Provider'),
                checked: allSourcesSelected, disabled: Boolean(loading) || !sources.length,
                onChange: (event) => toggleSources(sources.map(({ id }) => id), event.target.checked),
              }), 'Provider'),
              chosenSourcesCount ? h('span', { className: 'dsh-import-result' },
                t(`${chosenSourcesCount}/${sources.length}`, `${chosenSourcesCount}/${sources.length}`)) : null,
            ),
            h('div', { className: 'dsh-import-items', 'aria-busy': loading === 'sources' },
              sources.map((item) => {
                const itemEligible = item.projects.filter((project) => !project.invalid);
                const itemChosen = item.projects.filter((project) => project.mode);
                const itemAllChosen = item.projectsLoaded && itemEligible.length > 0 && itemChosen.length === itemEligible.length;
                const itemIndeterminate = itemChosen.length > 0 && !itemAllChosen;
                const itemHasError = Boolean(item.projectsError || item.projects.some((project) =>
                  project.importError || [...project.results.values()].some((result) => result.error)));
                return h('div', {
                  key: item.id,
                  className: `dsh-import-provider-row${source === item.id ? ' is-focused' : ''}`,
                  'data-failed': itemHasError ? '' : undefined,
                },
                  h('label', { className: 'dsh-import-provider-check' }, h('input', {
                    type: 'checkbox', className: 'dsh-import-checkbox',
                    'aria-label': t(`Select provider ${item.displayName}`, `选择 Provider ${item.displayName}`),
                    checked: itemAllChosen,
                    disabled: Boolean(loading) || (item.projectsLoaded && !itemEligible.length),
                    ref: (node) => { if (node) node.indeterminate = itemIndeterminate; },
                    onChange: (event) => toggleSources([item.id], event.target.checked),
                  })),
                  h('button', {
                    type: 'button', className: 'dsh-import-provider',
                    'aria-pressed': source === item.id,
                    disabled: saving || loading === 'opening',
                    onClick: () => {
                      if (source !== item.id || !item.projectsLoaded || item.projectsError) focusSource(item.id);
                    },
                  },
                    h('span', { className: 'dsh-import-provider-name' }, item.displayName),
                    itemChosen.length ? h('span', { className: 'dsh-import-count' }, itemChosen.length) : null,
                  ),
                );
              }),
              !sources.length && !loading && !error ? h('p', { className: 'dsh-import-placeholder' },
                t('Enable a provider with session import support.', '请启用支持会话导入的 Provider。')) : null,
            ),
          ),
          h('section', { className: 'dsh-import-list dsh-import-project-list', 'aria-label': t('Source projects', '来源项目') },
            h('div', { className: 'dsh-import-list-heading' },
              h('label', null, h('input', {
                ref: allProjectsCheckbox, type: 'checkbox', className: 'dsh-import-checkbox', 'aria-label': t('Select all projects', '全选项目'), checked: allChosenInActive, disabled: Boolean(loading) || !eligibleInActive.length,
                onChange: (event) => toggleProjects(source, eligibleInActive, event.target.checked),
              }), t('Projects', '项目')),
              h('span', { className: 'dsh-import-result' }, t(`Selected ${chosenInActive.length}/${eligibleInActive.length}`, `已选 ${chosenInActive.length}/${eligibleInActive.length}`)),
              failedProjectsInActive.length ? h('button', { type: 'button', className: 'dsh-import-fail-btn dsh-import-heading-spacer', 'aria-pressed': failedOnly,
                onClick: () => setFailedOnly(!failedOnly), disabled: saving },
              failedOnly ? t('Show all', '查看全部') : t('Show failures', '仅看失败')) : null,
            ),
            h('div', { className: 'dsh-import-items', 'aria-busy': loading === 'projects' },
              activeSource?.projectsError ? h('p', { className: 'dsh-import-placeholder dsh-import-error' }, activeSource.projectsError) : null,
              (failedOnly && failedProjectsInActive.length ? failedProjectsInActive : projects).map(renderProject),
              source && activeSource?.projectsLoaded && !projects.length && !loading && !activeSource.projectsError ? h('p', { className: 'dsh-import-placeholder' },
                t('No source projects found.', '没有找到来源项目。')) : null,
            ),
          ),
          h('section', { className: 'dsh-import-list dsh-import-session-list', 'aria-label': t('Project sessions', '项目会话') },
            h('div', { className: 'dsh-import-list-heading' },
              h(Button, {
                variant: 'ghost', size: 'sm', className: 'dsh-import-back',
                icon: h(IconChevronLeftOutlineRegular, { size: 14, 'aria-hidden': true }),
                onClick: () => setShowDetails(false),
              }, focused?.title || t('Projects', '返回项目')),
              focused && !focused.invalid ? sessionActions(focused) : h('span', null, t('Sessions', '会话')),
            ),
            focused?.importError
              ? h('p', { className: 'dsh-import-banner dsh-import-error', 'data-failed': '', tabIndex: -1 }, focused.importError)
              : null,
            h('div', { className: 'dsh-import-items', ref: sessionList }, focused && !focused.invalid ? renderSessions(focused)
              : h('p', { className: 'dsh-import-placeholder' }, focused
                ? t('This project directory is unavailable.', '该项目目录不可用。')
                : t('Click a project to view its sessions.', '点击项目查看会话。'))),
          ),
        ),
        h('footer', { className: 'dsh-import-footer' },
          h('div', { className: 'dsh-import-summary', 'aria-live': 'polite' },
            error || progress || (loading ? t('Loading…', '正在加载…') : null)
              || (counts.length || failures ? h(Fragment, null,
                counts.map((item) => h(Tag, { key: item, tone: 'neutral' }, item)),
                failures ? h('button', { type: 'button', className: 'dsh-import-fail-btn', onClick: showFailure },
                  t(`${failures} failed · Locate`, `${failures} 项失败 · 定位`)) : null)
                : allChosenEntries.length ? (chosenSourcesCount > 1
                  ? t(`${chosenSourcesCount} providers · ${allChosenEntries.length} projects · ${selectedCount} sessions selected`,
                    `已选 ${chosenSourcesCount} 个 Provider · ${allChosenEntries.length} 个项目 · ${selectedCount} 条会话`)
                  : t(`${allChosenEntries.length} projects · ${selectedCount} sessions selected`,
                    `已选 ${allChosenEntries.length} 个项目 · ${selectedCount} 条会话`)) : null)),
          h('div', { className: 'dsh-import-footer-actions' },
            ready && !allChosenEntries.length && !failures && !loading
              ? h(Button, { variant: 'primary', onClick: close }, t('Done', '完成'))
              : h(Fragment, null,
                h(Button, { variant: 'outline', disabled: saving, onClick: close },
                  ready ? t('Done', '完成') : t('Close', '关闭')),
                h(Button, { variant: 'primary', disabled: Boolean(loading) || !allChosenEntries.length, onClick: confirm },
                  saving ? t('Importing…', '导入中…') : retry ? t(`Retry ${retryCount} failures`, `重试 ${retryCount} 项失败`)
                    : allChosenEntries.length ? t(`Import ${allChosenEntries.length} projects`, `导入 ${allChosenEntries.length} 个项目`) : t('Import', '导入'))),
          ),
        ),
      ));
    }

    function ImportMenuItem({ onDismiss, openImport }) {
      const label = document.documentElement.lang.toLowerCase().startsWith('zh')
        ? '导入外部会话' : 'Import external session';
      return h(MenuItemButton, {
        icon: h(IconDownloadOutlineRegular, { size: 16, 'aria-hidden': true }),
        onSelect() {
          onDismiss();
          openImport();
        },
      }, label);
    }

    function ImportOverlay({ useImportState, openSession, openWorkspace, closeImport }) {
      const state = useImportState((value) => value);
      return state?.open ? h(Fragment, null,
        h('style', null, css),
        h(ImportDialog, {
          key: state.requestId || 0,
          initialSourceId: state.sourceId || null,
          openSession,
          openWorkspace,
          close: closeImport,
        }),
      ) : null;
    }

    return {
      name: 'external-agent-session-import-client',
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        let requestSeq = 0;
        const importState = createSnapshotStore({ open: false, sourceId: null, requestId: 0 });
        const openImport = (sourceId = null) => {
          requestSeq += 1;
          importState.set({
            open: true,
            sourceId: typeof sourceId === 'string' && sourceId.trim() ? sourceId.trim() : null,
            requestId: requestSeq,
          });
        };
        const closeImport = () => {
          importState.set({ open: false, sourceId: null, requestId: requestSeq });
        };
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          ctx.effect(() => {
            const onOpen = (event) => {
              if (typeof event?.preventDefault === 'function') event.preventDefault();
              const detail = event && typeof event === 'object' ? event.detail : null;
              openImport(typeof detail?.sourceId === 'string' ? detail.sourceId : null);
            };
            window.addEventListener(OPEN_IMPORT_EVENT, onOpen);
            return () => window.removeEventListener(OPEN_IMPORT_EVENT, onOpen);
          }, 'external-agent-session-import: open event listener');
        }
        ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register({
          name: 'sidebar.panellist.actions',
          id: 'external-agent-session-import',
          inject: () => ({ openImport: () => openImport(null) }),
        }, ImportMenuItem));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'external-agent-session-import',
          inject: () => ({
            hooks: { importState },
            openSession: (sessionId) => ctx.uiWorkspace.openSession(sessionId),
            async openWorkspace(workspaceId) {
              await ctx.uiWorkspace.openWorkspace(workspaceId);
              closeImport();
            },
            closeImport,
          }),
        }, ImportOverlay));
      },
    };
  },
});
