/**
 * Browser half of `dsh-external-host-bridge`.
 *
 * Mounts a quiet, token-native "External Engine x Preset bridge status" trigger
 * with an interactive popover menu (details + per-session bridge toggle) in:
 *   1. `conversation.hero.options` (new-session Hero row, beside the Preset selector)
 *   2. `conversation.composer.dock` (active session footer below composer, beside ContextMeter)
 *
 * Automatically hidden when the active engine is native Harness (`!isExternalEngine`)
 * or when `dsh-external-host-bridge` is disabled/unloaded.
 */
window.__ModuleLoader__.load({
  id: 'dsh-external-host-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    let Tooltip = null;
    let Menu = null;
    let Switch = null;
    let ChevronDownIcon = null;
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (primitives && typeof primitives.Tooltip === 'function') Tooltip = primitives.Tooltip;
      if (primitives && typeof primitives.Menu === 'function') Menu = primitives.Menu;
      if (primitives && typeof primitives.Switch === 'function') Switch = primitives.Switch;
      if (primitives && typeof primitives.IconChevronDownOutlineRegular === 'function') {
        ChevronDownIcon = primitives.IconChevronDownOutlineRegular;
      }
    } catch {}

    const STYLE_TAG_ID = 'dsh-external-host-bridge/PresetBridgeHint.css';
    const LOCALE_NS = 'dsh-external-host-bridge';
    const DRIVERS_API_PATH = '/api/dsh-external-agents/drivers';
    const SESSION_BRIDGE_API_PATH = '/api/dsh-external-agents/host-bridge/session';
    const EMPTY_DIRECTORY_SNAPSHOT = Object.freeze({ current: null, groups: [], status: 'idle' });
    const EMPTY_SESSIONS_SNAPSHOT = Object.freeze({ byId: {} });
    const EMPTY_DRIVERS_SNAPSHOT = Object.freeze({ drivers: [], loaded: true });
    const EMPTY_TOOLS_LIST = Object.freeze([]);
    const EMPTY_SESSION_OVERRIDE_SNAPSHOT = Object.freeze({
      bySessionId: {},
      toolsBySessionId: {},
      metaBySessionId: {},
      loadingToolsBySessionId: {},
      pendingBySessionId: {},
      errorBySessionId: {},
      globalEnabled: true,
    });

    const DICTIONARIES = {
      zh: {
        'status.standard.label': '{engine} + Harness 工具',
        'status.standard.detail':
          '文件读写与终端由 {engine} 执行；同时可使用 Harness 的插件、技能、定时任务和子智能体。',
        'status.cordis.label': '{engine} + 插件开发工具',
        'status.cordis.detail':
          '文件读写与终端由 {engine} 执行；同时可使用 Harness 的插件编写、运行时检查与宿主工具。',
        'status.ptc.label': '{engine} + Harness 工具 · 不走 run_code',
        'status.ptc.detail':
          '{engine} 直接调用自有工具与 Harness 工具，不经 run_code 执行；切回 Harness 时仍可正常使用 PTC。',
        'status.minimal.label': '仅 {engine} 原生工具',
        'status.minimal.detail':
          '仅使用 {engine} 自带能力，不接入 Harness 插件、技能与环境上下文。',
        'status.context_only.label': '{engine} · 仅宿主上下文',
        'status.context_only.detail':
          '{engine} 暂不支持按轮挂载 Harness MCP 工具；仅注入当前环境上下文，文件读写与终端由 {engine} 原生执行。',
        'status.custom.label': '{engine} + 当前模式工具',
        'status.custom.detail':
          '文件读写与终端由 {engine} 执行；同时可使用「{preset}」模式与已安装插件提供的 Harness 工具。',
        'status.session_off.label': '仅 {engine} 原生工具 · 本会话已关闭桥接',
        'status.session_off.detail':
          '当前会话已关闭 Harness 桥接，仅使用 {engine} 自带能力；不再挂载 Harness 工具，也不注入宿主上下文。',
        'status.global_off.label': '仅 {engine} 原生工具 · 桥接已停用',
        'status.global_off.detail':
          '宿主桥接插件已在全局配置中关闭，仅使用 {engine} 原生能力。',
        'status.partial.label': '{engine} + Harness ({enabled}/{total})',
        'status.partial.detail':
          '当前会话已向 {engine} 桥接 {enabled}/{total} 项 Harness 能力；点击可逐项调整。',
        'menu.title': 'Harness 能力桥接',
        'menu.toggle.label': '为本会话桥接 Harness 能力',
        'menu.toggle.desc.on': '下一轮将向 {engine} 挂载 Harness 工具与宿主上下文。',
        'menu.toggle.desc.off': '已关闭；下一轮起仅使用 {engine} 原生工具，不再挂载 Harness 能力。',
        'menu.toggle.desc.context_only': '当前引擎不支持 MCP 工具，开启时仅向 {engine} 注入宿主上下文。',
        'menu.toggle.desc.minimal': '当前「Minimal」模式本身不桥接 Harness 工具。',
        'menu.toggle.desc.global_off': '已在全局配置中关闭宿主桥接插件，无法在单会话中开启。',
        'menu.section.capabilities': '桥接能力',
        'menu.section.tools': '桥接工具',
        'menu.section.count': '{enabled}/{total}',
        'menu.action.all': '全选',
        'menu.action.none': '全不选',
        'menu.item.hostContext.name': '宿主环境上下文',
        'menu.item.hostContext.desc': '注入当前工作区、技能与预设说明',
        'menu.item.hostContext.previewShow': '查看内容',
        'menu.item.hostContext.previewHide': '收起内容',
        'menu.item.hostContext.previewEmpty': '当前会话无可注入的宿主上下文内容。',
        'menu.tools.loading': '正在读取可桥接工具…',
        'menu.tools.empty': '当前模式下没有可桥接的 Harness 工具。',
        'menu.tools.mcpUnsupported': '{engine} 暂不支持按轮挂载 MCP 工具，仅支持宿主环境上下文。',
        'menu.tools.planMode': '当前处于 Plan 模式，仅开放只读 Harness 工具；只能关闭已支持项。',
        'menu.item.switchAria': '切换 {name}',
        'menu.cat.skill': '技能',
        'menu.cat.subagent': '子智能体',
        'menu.cat.schedule': '定时任务',
        'menu.cat.goal': '目标',
        'menu.cat.plugin': '插件管理',
        'menu.cat.cordis': '插件开发',
        'menu.cat.session': '会话检索',
        'menu.cat.mcp': 'MCP',
        'menu.cat.web': '联网',
        'menu.cat.other': '其他',
        'menu.note.nextTurn': '更改仅影响当前会话，从下一轮对话开始生效。',
        'menu.note.contextFallback': '若此前轮次已写入外部线程历史，旧上下文可能仍保留在历史中。',
        'menu.error.updateFailed': '更新失败：{reason}',
        'trigger.aria': 'Harness 能力桥接：{label}',
      },
      en: {
        'status.standard.label': '{engine} + Harness tools',
        'status.standard.detail':
          'File editing and shell run natively in {engine}; Harness plugins, skills, schedules, goals, and subagents are also available.',
        'status.cordis.label': '{engine} + Plugin dev tools',
        'status.cordis.detail':
          'File editing and shell run natively in {engine}; Harness plugin authoring, runtime inspection, and host tools are also available.',
        'status.ptc.label': '{engine} + Harness tools · no run_code',
        'status.ptc.detail':
          '{engine} calls its own tools and Harness tools directly without run_code; switching back to Harness keeps PTC intact.',
        'status.minimal.label': '{engine} native tools only',
        'status.minimal.detail':
          'Uses only {engine} native tools without Harness plugins, skills, or host context.',
        'status.context_only.label': '{engine} · host context only',
        'status.context_only.detail':
          '{engine} does not support per-turn Harness MCP tools yet; only host environment context is injected while file editing and shell run natively in {engine}.',
        'status.custom.label': '{engine} + Mode tools',
        'status.custom.detail':
          'File editing and shell run natively in {engine}; Harness tools from the "{preset}" mode and installed plugins are also available.',
        'status.session_off.label': '{engine} native tools only · bridge off',
        'status.session_off.detail':
          'Harness bridging is turned off for this session; only {engine} native capabilities are used without Harness tools or host context.',
        'status.global_off.label': '{engine} native tools only · bridge disabled',
        'status.global_off.detail':
          'The host bridge plugin is disabled globally; only {engine} native capabilities are used.',
        'status.partial.label': '{engine} + Harness ({enabled}/{total})',
        'status.partial.detail':
          '{enabled} of {total} Harness capabilities are bridged to {engine} in this session; click to customize.',
        'menu.title': 'Harness Bridge',
        'menu.toggle.label': 'Bridge Harness in this session',
        'menu.toggle.desc.on': 'Next turn exposes Harness tools and host context to {engine}.',
        'menu.toggle.desc.off': 'Off; next turn uses {engine} native tools only without Harness bridging.',
        'menu.toggle.desc.context_only': 'This engine does not support MCP tools; enabling injects host context only.',
        'menu.toggle.desc.minimal': 'The "Minimal" mode does not bridge Harness tools.',
        'menu.toggle.desc.global_off': 'Host bridging is disabled globally in plugin config.',
        'menu.section.capabilities': 'Bridged capabilities',
        'menu.section.tools': 'Bridged tools',
        'menu.section.count': '{enabled}/{total}',
        'menu.action.all': 'All',
        'menu.action.none': 'None',
        'menu.item.hostContext.name': 'Host context',
        'menu.item.hostContext.desc': 'Workspace, skills, and preset guidance',
        'menu.item.hostContext.previewShow': 'View content',
        'menu.item.hostContext.previewHide': 'Hide content',
        'menu.item.hostContext.previewEmpty': 'No host context content will be injected in this session.',
        'menu.tools.loading': 'Loading bridgeable tools…',
        'menu.tools.empty': 'No bridgeable Harness tools in this mode.',
        'menu.tools.mcpUnsupported': '{engine} does not support per-turn MCP tools; only host context is available.',
        'menu.tools.planMode': 'Plan mode is active; only read-only Harness tools are available to toggle.',
        'menu.item.switchAria': 'Toggle {name}',
        'menu.cat.skill': 'Skill',
        'menu.cat.subagent': 'Subagent',
        'menu.cat.schedule': 'Schedule',
        'menu.cat.goal': 'Goal',
        'menu.cat.plugin': 'Plugin',
        'menu.cat.cordis': 'Cordis',
        'menu.cat.session': 'Session',
        'menu.cat.mcp': 'MCP',
        'menu.cat.web': 'Web',
        'menu.cat.other': 'Tool',
        'menu.note.nextTurn': 'Applies only to this session starting from the next turn.',
        'menu.note.contextFallback': 'Host context injected in earlier turns may remain in the external thread history.',
        'menu.error.updateFailed': 'Update failed: {reason}',
        'trigger.aria': 'Harness bridge: {label}',
      },
    };

    const CSS_TEXT = [
      '.dsh-host-bridge-hint{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:380px;padding:1px 6px;border:none;background:transparent;border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));font-family:inherit;font-size:var(--dsh-content-font-size-secondary,12px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;user-select:none;cursor:pointer;transition:color 120ms ease,background-color 120ms ease}',
      // Let the hero options fill the row. The hint takes the leading edge and
      // its auto margin keeps the remaining options at the trailing edge.
      '[class*="heroOptions"]:has(.dsh-host-bridge-hero-entry){flex:1 1 0;margin-left:0}',
      '[class*="heroOptions"]>:has(.dsh-host-bridge-hero-entry){margin-inline-end:auto}',
      '.dsh-host-bridge-hero-entry{display:flex;min-width:0;margin-inline-end:auto}',
      '.dsh-host-bridge-hero-entry>*{min-width:0;max-width:100%}',
      '.dsh-host-bridge-hint[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-hint:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b82f6));outline-offset:1px}',
      '@media (hover:hover){.dsh-host-bridge-hint:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-secondary,inherit)}}',
      '.dsh-host-bridge-hint-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:13px;height:13px;opacity:.85}',
      '.dsh-host-bridge-hint-icon svg{width:13px;height:13px;display:block}',
      '.dsh-host-bridge-hint-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-host-bridge-hint-chevron{display:inline-flex;align-items:center;justify-content:center;flex:none;width:11px;height:11px;opacity:.65;transition:transform 140ms ease}',
      '.dsh-host-bridge-hint[aria-expanded="true"] .dsh-host-bridge-hint-chevron{transform:rotate(180deg);opacity:.9}',
      '.dsh-host-bridge-hint[data-surface="hero"]{color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:18px;padding:2px 7px}',
      '.dsh-host-bridge-hint[data-surface="hero"] .dsh-host-bridge-hint-icon{opacity:1}',
      '.dsh-host-bridge-hint[data-surface="hero"] .dsh-host-bridge-hint-chevron{color:var(--dsw-alias-label-caption,currentColor);opacity:1}',
      '.dsh-host-bridge-hint-chevron svg{width:11px;height:11px;display:block}',
      '.dsh-host-bridge-menu{width:320px;max-width:min(340px,calc(100vw - 24px))}',
      '.dsh-host-bridge-popover{display:flex;flex-direction:column;gap:8px;padding:10px 10px 9px;font-family:var(--dsw-font-family,inherit);color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-popover-header{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:0 2px}',
      '.dsh-host-bridge-popover-title{display:inline-flex;align-items:center;gap:6px;font-size:13px;line-height:18px;font-weight:560;color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-popover-sep{height:0.5px;background:var(--dsw-alias-border-l3,rgba(128,128,128,.18));margin:0 2px}',
      '.dsh-host-bridge-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px}',
      '.dsh-host-bridge-section-title{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;line-height:16px;font-weight:500;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85))}',
      '.dsh-host-bridge-section-count{display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:999px;font-size:10.5px;line-height:14px;font-weight:500;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-secondary,inherit)}',
      '.dsh-host-bridge-section-actions{display:inline-flex;align-items:center;gap:4px}',
      '.dsh-host-bridge-link-btn{border:none;background:transparent;padding:1px 5px;border-radius:4px;font:inherit;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));cursor:pointer;transition:background-color 120ms ease,color 120ms ease}',
      '.dsh-host-bridge-link-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-link-btn:disabled{opacity:.4;cursor:not-allowed}',
      '.dsh-host-bridge-cap-list{display:flex;flex-direction:column;gap:2px;max-height:248px;overflow-y:auto;padding-right:2px}',
      '.dsh-host-bridge-cap-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 6px;border-radius:var(--dsw-radius-sm,6px);transition:background-color 120ms ease}',
      '.dsh-host-bridge-cap-item:hover:not([data-disabled="true"]){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}',
      '.dsh-host-bridge-cap-item[data-disabled="true"] .dsh-host-bridge-cap-name{color:var(--dsw-alias-label-secondary,rgba(100,100,100,.92))}',
      '.dsh-host-bridge-cap-body{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}',
      '.dsh-host-bridge-cap-top{display:flex;align-items:center;gap:6px;min-width:0}',
      '.dsh-host-bridge-cap-name{font-size:12px;line-height:17px;font-weight:500;color:var(--dsw-alias-label-primary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-host-bridge-cap-name[data-mono="true"]{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px}',
      '.dsh-host-bridge-cap-tag{flex:none;font-size:10px;line-height:14px;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85))}',
      '.dsh-host-bridge-cap-desc{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal}',
      '.dsh-host-bridge-cap-switch{flex:none;display:inline-flex;align-items:center}',
      '.dsh-host-bridge-context-card{display:flex;flex-direction:column;gap:6px;padding:7px 8px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.06))}',
      '.dsh-host-bridge-context-row{display:flex;align-items:center;justify-content:space-between;gap:10px}',
      '.dsh-host-bridge-context-meta{display:flex;align-items:center;gap:6px;margin-top:2px}',
      '.dsh-host-bridge-preview-toggle{display:inline-flex;align-items:center;gap:3px;border:none;background:transparent;padding:0;font:inherit;font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary,rgba(90,90,90,.92));cursor:pointer}',
      '.dsh-host-bridge-preview-toggle:hover{color:var(--dsw-alias-label-primary,inherit);text-decoration:underline}',
      '.dsh-host-bridge-context-preview{margin:0;padding:7px 8px;max-height:156px;overflow:auto;border-radius:5px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.72));font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:10.5px;line-height:15px;color:var(--dsw-alias-label-secondary,rgba(80,80,80,.95));white-space:pre-wrap;word-break:break-word}',
      '.dsh-host-bridge-empty{margin:2px 4px;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));white-space:normal}',
      '.dsh-host-bridge-popover-note{margin:0 2px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.82));white-space:normal}',
      '.dsh-host-bridge-popover-error{margin:0 2px;font-size:11.5px;line-height:16px;color:var(--dsw-alias-state-error-primary,#dc2626);white-space:normal}',
      '.dsh-host-bridge-fallback-switch{position:relative;display:inline-flex;align-items:center;flex:none;width:32px;height:18px;padding:2px;border:none;border-radius:999px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.35));cursor:pointer;transition:background-color 140ms ease}',
      '.dsh-host-bridge-fallback-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary,#3b82f6)}',
      '.dsh-host-bridge-fallback-switch:disabled{opacity:.45;cursor:not-allowed}',
      '.dsh-host-bridge-fallback-switch-thumb{width:14px;height:14px;border-radius:50%;background:#fff;transform:translateX(0);transition:transform 140ms ease}',
      '.dsh-host-bridge-fallback-switch[aria-checked="true"] .dsh-host-bridge-fallback-switch-thumb{transform:translateX(14px)}',
    ].join('');

    function ensureStyles() {
      if (typeof document === 'undefined') return;
      let style = document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`);
      if (!style) {
        style = document.createElement('style');
        style.dataset.plugin = 'dsh-external-host-bridge';
        style.dataset.pluginCss = STYLE_TAG_ID;
        document.head.appendChild(style);
      }
      style.textContent = CSS_TEXT;
    }

    function resolveApiUrl(apiPath) {
      const relPath = String(apiPath || '').replace(/^\/+/, '');
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(relPath, document.baseURI).href;
        } catch {}
      }
      return apiPath;
    }

    function createDriversStore() {
      let snapshot = { drivers: [], loaded: false };
      let inFlight = null;
      let pendingRefresh = false;
      const listeners = new Set();

      const notify = () => {
        for (const listener of listeners) {
          try { listener(); } catch {}
        }
      };

      const refresh = () => {
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
          if (!snapshot.loaded) {
            snapshot = { drivers: snapshot.drivers, loaded: true };
            notify();
          }
          return Promise.resolve(snapshot);
        }
        if (inFlight) {
          pendingRefresh = true;
          return inFlight;
        }
        inFlight = window
          .fetch(resolveApiUrl(DRIVERS_API_PATH), { method: 'GET', credentials: 'same-origin' })
          .then((res) => (res && res.ok ? res.json() : null))
          .then((payload) => {
            if (payload && Array.isArray(payload.drivers)) {
              snapshot = { drivers: payload.drivers, loaded: true };
              notify();
            } else if (!snapshot.loaded) {
              snapshot = { drivers: snapshot.drivers, loaded: true };
              notify();
            }
            return snapshot;
          })
          .catch(() => {
            if (!snapshot.loaded) {
              snapshot = { drivers: snapshot.drivers, loaded: true };
              notify();
            }
            return snapshot;
          })
          .finally(() => {
            inFlight = null;
            if (pendingRefresh) {
              pendingRefresh = false;
              void refresh();
            }
          });
        return inFlight;
      };

      return {
        getSnapshot: () => snapshot,
        subscribe: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        refresh,
      };
    }

    function createSessionBridgeStore() {
      let snapshot = EMPTY_SESSION_OVERRIDE_SNAPSHOT;
      const listeners = new Set();
      const inflightReads = new Map();
      const versionBySessionId = new Map();
      const pendingWritesBySessionId = new Map();

      const nextVersion = (sessionId) => {
        const next = (versionBySessionId.get(sessionId) || 0) + 1;
        versionBySessionId.set(sessionId, next);
        return next;
      };
      const isCurrentVersion = (sessionId, version) =>
        (versionBySessionId.get(sessionId) || 0) === version;

      const notify = () => {
        for (const listener of listeners) {
          try { listener(); } catch {}
        }
      };

      const updateSnapshot = (updater) => {
        const next = updater(snapshot);
        if (next !== snapshot) {
          snapshot = next;
          notify();
        }
      };

      const normalizeState = (raw, fallback) => ({
        enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : fallback?.enabled !== false,
        hostContext:
          typeof raw?.hostContext === 'boolean' ? raw.hostContext : fallback?.hostContext !== false,
        disabledTools: Array.isArray(raw?.disabledTools)
          ? raw.disabledTools.filter((item) => typeof item === 'string')
          : Array.isArray(fallback?.disabledTools)
            ? fallback.disabledTools
            : EMPTY_TOOLS_LIST,
      });

      const loadSession = (sessionId) => {
        if (typeof sessionId !== 'string' || !sessionId.trim()) return Promise.resolve(null);
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
          return Promise.resolve(null);
        }
        const existingRead = inflightReads.get(sessionId);
        if (existingRead && isCurrentVersion(sessionId, existingRead.version)) {
          return existingRead.promise;
        }
        const reqVersion = nextVersion(sessionId);
        updateSnapshot((prev) => ({
          ...prev,
          loadingToolsBySessionId: { ...prev.loadingToolsBySessionId, [sessionId]: true },
        }));
        const url = new URL(resolveApiUrl(SESSION_BRIDGE_API_PATH), window.location?.href || 'http://localhost');
        url.searchParams.set('sessionId', sessionId);
        const req = window
          .fetch(url.href, { method: 'GET', credentials: 'same-origin' })
          .then(async (res) => {
            const payload = res ? await res.json().catch(() => null) : null;
            if (!res || !res.ok) {
              throw new Error(payload?.error || res?.statusText || `HTTP ${res?.status || 'error'}`);
            }
            return payload;
          })
          .then((payload) => {
            if (!payload || typeof payload !== 'object') return null;
            if (!isCurrentVersion(sessionId, reqVersion)) return payload;
            updateSnapshot((prev) => {
              const nextState = normalizeState(payload, prev.bySessionId[sessionId]);
              const nextGlobal =
                typeof payload.globalEnabled === 'boolean'
                  ? payload.globalEnabled
                  : prev.globalEnabled;
              const nextTools = Array.isArray(payload.tools)
                ? payload.tools
                : prev.toolsBySessionId[sessionId];
              const nextMeta = {
                presetId: typeof payload.presetId === 'string' ? payload.presetId : null,
                planMode: Boolean(payload.planMode),
                hostContextSupported: payload.hostContextSupported !== false,
                hostContextPreview:
                  typeof payload.hostContextPreview === 'string'
                    ? payload.hostContextPreview
                    : prev.metaBySessionId?.[sessionId]?.hostContextPreview || '',
              };
              return {
                ...prev,
                bySessionId: { ...prev.bySessionId, [sessionId]: nextState },
                toolsBySessionId:
                  nextTools !== undefined
                    ? { ...prev.toolsBySessionId, [sessionId]: nextTools }
                    : prev.toolsBySessionId,
                metaBySessionId: { ...prev.metaBySessionId, [sessionId]: nextMeta },
                errorBySessionId: { ...prev.errorBySessionId, [sessionId]: null },
                globalEnabled: nextGlobal,
              };
            });
            return payload;
          })
          .catch((error) => {
            if (isCurrentVersion(sessionId, reqVersion)) {
              const message = error instanceof Error ? error.message : String(error);
              updateSnapshot((prev) => ({
                ...prev,
                errorBySessionId: { ...prev.errorBySessionId, [sessionId]: message },
              }));
            }
            return null;
          })
          .finally(() => {
            const currentRead = inflightReads.get(sessionId);
            if (currentRead && currentRead.version === reqVersion) {
              inflightReads.delete(sessionId);
              updateSnapshot((prev) => ({
                ...prev,
                loadingToolsBySessionId: { ...prev.loadingToolsBySessionId, [sessionId]: false },
              }));
            }
          });
        inflightReads.set(sessionId, { version: reqVersion, promise: req });
        return req;
      };

      const updateSession = async (sessionId, patch, currentState) => {
        if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') return null;
        const reqVersion = nextVersion(sessionId);
        pendingWritesBySessionId.set(sessionId, (pendingWritesBySessionId.get(sessionId) || 0) + 1);
        const previousOverride = snapshot.bySessionId[sessionId];
        const optimistic = normalizeState(patch, currentState || previousOverride);
        updateSnapshot((prev) => ({
          ...prev,
          bySessionId: { ...prev.bySessionId, [sessionId]: optimistic },
          pendingBySessionId: { ...prev.pendingBySessionId, [sessionId]: true },
          errorBySessionId: { ...prev.errorBySessionId, [sessionId]: null },
        }));
        try {
          const res = await window.fetch(resolveApiUrl(SESSION_BRIDGE_API_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, ...patch }),
          });
          const payload = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(payload?.error || res.statusText || `HTTP ${res.status}`);
          }
          if (!isCurrentVersion(sessionId, reqVersion)) return payload;
          updateSnapshot((prev) => ({
            ...prev,
            bySessionId: {
              ...prev.bySessionId,
              [sessionId]: normalizeState(payload, optimistic),
            },
            toolsBySessionId: Array.isArray(payload.tools)
              ? { ...prev.toolsBySessionId, [sessionId]: payload.tools }
              : prev.toolsBySessionId,
            metaBySessionId: {
              ...prev.metaBySessionId,
              [sessionId]: {
                presetId: typeof payload.presetId === 'string' ? payload.presetId : null,
                planMode: Boolean(payload.planMode),
                hostContextSupported: payload.hostContextSupported !== false,
                hostContextPreview:
                  typeof payload.hostContextPreview === 'string'
                    ? payload.hostContextPreview
                    : prev.metaBySessionId?.[sessionId]?.hostContextPreview || '',
              },
            },
            globalEnabled:
              typeof payload.globalEnabled === 'boolean' ? payload.globalEnabled : prev.globalEnabled,
            errorBySessionId: { ...prev.errorBySessionId, [sessionId]: null },
          }));
          return payload;
        } catch (error) {
          if (!isCurrentVersion(sessionId, reqVersion)) return null;
          const message = error instanceof Error ? error.message : String(error);
          updateSnapshot((prev) => {
            const nextBySession = { ...prev.bySessionId };
            if (previousOverride) nextBySession[sessionId] = previousOverride;
            else delete nextBySession[sessionId];
            return {
              ...prev,
              bySessionId: nextBySession,
              errorBySessionId: { ...prev.errorBySessionId, [sessionId]: message },
            };
          });
          return null;
        } finally {
          const remaining = Math.max(0, (pendingWritesBySessionId.get(sessionId) || 1) - 1);
          if (remaining === 0) {
            pendingWritesBySessionId.delete(sessionId);
            updateSnapshot((prev) => ({
              ...prev,
              pendingBySessionId: { ...prev.pendingBySessionId, [sessionId]: false },
            }));
          } else {
            pendingWritesBySessionId.set(sessionId, remaining);
          }
        }
      };

      return {
        getSnapshot: () => snapshot,
        subscribe: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        loadSession,
        updateSession,
      };
    }

    function BridgeIcon({ muted }) {
      if (muted) {
        return h(
          'svg',
          {
            viewBox: '0 0 16 16',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: '1.4',
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('circle', { cx: '8', cy: '8', r: '5.5' }),
          h('path', { d: 'M4.5 11.5L11.5 4.5' }),
        );
      }
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.4',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M6.2 9.8L9.8 6.2' }),
        h('path', { d: 'M7.6 4.4L9.1 2.9a2.5 2.5 0 0 1 3.5 3.5l-1.5 1.5' }),
        h('path', { d: 'M8.4 11.6L6.9 13.1a2.5 2.5 0 0 1-3.5-3.5l1.5-1.5' }),
      );
    }

    function FallbackSwitch({ checked, disabled, onChange, label }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': String(Boolean(checked)),
          'aria-label': label,
          disabled: Boolean(disabled),
          className: 'dsh-host-bridge-fallback-switch',
          onClick: () => {
            if (!disabled && typeof onChange === 'function') onChange(!checked);
          },
        },
        h('span', { className: 'dsh-host-bridge-fallback-switch-thumb', 'aria-hidden': 'true' }),
      );
    }

    function presetStatusKey(
      presetId,
      supportsMcpServers = true,
      sessionBridgeEnabled = true,
      globalEnabled = true,
    ) {
      if (!globalEnabled) return 'global_off';
      if (presetId === 'minimal') return 'minimal';
      if (!sessionBridgeEnabled) return 'session_off';
      if (supportsMcpServers === false) return 'context_only';
      switch (presetId) {
        case 'standard':
          return 'standard';
        case 'cordis':
          return 'cordis';
        case 'ptc':
          return 'ptc';
        default:
          return 'custom';
      }
    }

    function PresetBridgeHint({
      surface,
      sessionId,
      available,
      directory,
      sessionsListStore,
      driversStore,
      sessionBridgeStore,
      defaultPresetStore,
      loadDirectory,
      loadDefaultPreset,
      t,
    }) {
      ensureStyles();
      const [menuOpen, setMenuOpen] = React.useState(false);
      const [contextPreviewOpen, setContextPreviewOpen] = React.useState(false);

      const dirState = React.useSyncExternalStore(
        directory ? directory.subscribe : () => () => {},
        directory ? directory.getSnapshot : () => EMPTY_DIRECTORY_SNAPSHOT,
        directory ? directory.getSnapshot : () => EMPTY_DIRECTORY_SNAPSHOT,
      );
      const sessionsState = React.useSyncExternalStore(
        sessionsListStore ? sessionsListStore.subscribe : () => () => {},
        sessionsListStore ? sessionsListStore.getSnapshot : () => EMPTY_SESSIONS_SNAPSHOT,
        sessionsListStore ? sessionsListStore.getSnapshot : () => EMPTY_SESSIONS_SNAPSHOT,
      );
      const driversState = React.useSyncExternalStore(
        driversStore ? driversStore.subscribe : () => () => {},
        driversStore ? driversStore.getSnapshot : () => EMPTY_DRIVERS_SNAPSHOT,
        driversStore ? driversStore.getSnapshot : () => EMPTY_DRIVERS_SNAPSHOT,
      );
      const sessionBridgeState = React.useSyncExternalStore(
        sessionBridgeStore ? sessionBridgeStore.subscribe : () => () => {},
        sessionBridgeStore ? sessionBridgeStore.getSnapshot : () => EMPTY_SESSION_OVERRIDE_SNAPSHOT,
        sessionBridgeStore ? sessionBridgeStore.getSnapshot : () => EMPTY_SESSION_OVERRIDE_SNAPSHOT,
      );
      const defaultPresetId = React.useSyncExternalStore(
        defaultPresetStore ? defaultPresetStore.subscribe : () => () => {},
        defaultPresetStore ? defaultPresetStore.getSnapshot : () => 'standard',
        defaultPresetStore ? defaultPresetStore.getSnapshot : () => 'standard',
      );

      React.useEffect(() => {
        if (available && typeof loadDirectory === 'function') loadDirectory();
      }, [available, loadDirectory]);

      React.useEffect(() => {
        if (typeof loadDefaultPreset === 'function') loadDefaultPreset();
      }, [loadDefaultPreset]);

      const summary = sessionId ? sessionsState?.byId?.[sessionId] : undefined;
      const sessionPreset = summary?.projectionValues?.agentPreset;
      const presetId =
        typeof sessionPreset === 'string' && sessionPreset.length > 0
          ? sessionPreset
          : defaultPresetId || 'standard';

      React.useEffect(() => {
        if (menuOpen && sessionId && sessionBridgeStore) {
          sessionBridgeStore.loadSession(sessionId);
        }
      }, [menuOpen, sessionId, presetId, sessionBridgeStore]);

      React.useEffect(() => {
        setMenuOpen(false);
        setContextPreviewOpen(false);
      }, [sessionId]);

      const translate = (key, params) => {
        if (typeof t === 'function') {
          try {
            const value = t(key, params);
            if (value && value !== key) return value;
          } catch {}
        }
        let text = DICTIONARIES.en[key] || key;
        if (params && typeof params === 'object') {
          text = text.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name) =>
            name in params ? String(params[name]) : match,
          );
        }
        return text;
      };

      if (!available || !directory || !driversState.loaded) return null;

      const currentProvider = dirState?.current?.provider;
      const registeredDrivers = Array.isArray(driversState.drivers) ? driversState.drivers : [];
      const activeDriver = currentProvider
        ? registeredDrivers.find((drv) => drv.providerId === currentProvider)
        : null;
      if (!activeDriver) return null;
      const engineLabel =
        (typeof activeDriver.shortLabel === 'string' && activeDriver.shortLabel.trim()) ||
        (typeof activeDriver.displayName === 'string' && activeDriver.displayName.trim()) ||
        activeDriver.id;

      const projectedBridge = summary?.projectionValues?.externalHostBridge;
      const localBridge = sessionId ? sessionBridgeState.bySessionId[sessionId] : undefined;
      const sessionTools = sessionId ? sessionBridgeState.toolsBySessionId[sessionId] : undefined;
      const sessionMeta = sessionId ? sessionBridgeState.metaBySessionId?.[sessionId] : undefined;
      const loadingTools = Boolean(sessionId && sessionBridgeState.loadingToolsBySessionId[sessionId]);
      const pending = Boolean(sessionId && sessionBridgeState.pendingBySessionId[sessionId]);
      const errorMessage = sessionId ? sessionBridgeState.errorBySessionId[sessionId] : null;
      const globalEnabled = sessionBridgeState.globalEnabled !== false;

      const effectiveSource =
        localBridge && typeof localBridge === 'object'
          ? localBridge
          : projectedBridge && typeof projectedBridge === 'object'
            ? projectedBridge
            : undefined;
      const sessionBridgeEnabled = effectiveSource?.enabled !== false;
      const hostContextEnabled = effectiveSource?.hostContext !== false;
      const disabledTools = Array.isArray(effectiveSource?.disabledTools)
        ? effectiveSource.disabledTools
        : EMPTY_TOOLS_LIST;
      const disabledToolSet = new Set(disabledTools);
      const currentSessionState = {
        enabled: sessionBridgeEnabled,
        hostContext: hostContextEnabled,
        disabledTools,
      };

      const supportsMcpServers = activeDriver.capabilities?.mcpServers !== false;
      const supportsSystemPromptAppend = activeDriver.capabilities?.systemPromptAppend !== false;
      const planModeActive = Boolean(sessionMeta?.planMode);
      const hostContextPreview =
        typeof sessionMeta?.hostContextPreview === 'string' ? sessionMeta.hostContextPreview : '';
      const hostContextSupported =
        globalEnabled && presetId !== 'minimal' && sessionMeta?.hostContextSupported !== false;
      const candidateTools =
        globalEnabled && presetId !== 'minimal' && supportsMcpServers && Array.isArray(sessionTools)
          ? sessionTools
          : EMPTY_TOOLS_LIST;
      const modeSupported = hostContextSupported || candidateTools.length > 0;
      const totalCapCount = (hostContextSupported ? 1 : 0) + candidateTools.length;
      const enabledToolsCount = candidateTools.reduce(
        (count, tool) => (disabledToolSet.has(tool.name) ? count : count + 1),
        0,
      );
      const enabledCapCount = (hostContextSupported && hostContextEnabled ? 1 : 0) + enabledToolsCount;
      const hasDisabledCandidateTool = candidateTools.some((tool) => disabledToolSet.has(tool.name));
      const hasPartialSelection =
        globalEnabled &&
        modeSupported &&
        sessionBridgeEnabled &&
        ((hostContextSupported && !hostContextEnabled) || hasDisabledCandidateTool);

      const baseKey = presetStatusKey(presetId, supportsMcpServers, sessionBridgeEnabled, globalEnabled);
      const key = hasPartialSelection && sessionTools !== undefined ? 'partial' : baseKey;
      const params = {
        engine: engineLabel,
        preset: presetId,
        enabled: enabledCapCount,
        total: totalCapCount,
      };
      const label = translate(`status.${key}.label`, params);
      const detail = translate(`status.${key}.detail`, params);
      const muted =
        key === 'minimal' ||
        key === 'context_only' ||
        key === 'session_off' ||
        key === 'global_off';
      const bridgeActive =
        globalEnabled && modeSupported && sessionBridgeEnabled;
      const toggleDisabled = !globalEnabled || !modeSupported || !sessionId || pending;
      const itemsDisabled = toggleDisabled || !sessionBridgeEnabled;

      const handleToggleChange = (nextEnabled) => {
        if (toggleDisabled || !sessionBridgeStore || !sessionId) return;
        void sessionBridgeStore.updateSession(
          sessionId,
          { enabled: Boolean(nextEnabled) },
          currentSessionState,
        );
      };

      const handleHostContextToggle = (nextHostContext) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        void sessionBridgeStore.updateSession(
          sessionId,
          { hostContext: Boolean(nextHostContext) },
          currentSessionState,
        );
      };

      const handleToolToggle = (toolName, nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const nextSet = new Set(disabledTools);
        if (nextChecked) nextSet.delete(toolName);
        else nextSet.add(toolName);
        void sessionBridgeStore.updateSession(
          sessionId,
          { disabledTools: Array.from(nextSet) },
          currentSessionState,
        );
      };

      const handleSelectAll = () => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const candidateNameSet = new Set(candidateTools.map((tool) => tool.name));
        const preservedDisabled = disabledTools.filter((name) => !candidateNameSet.has(name));
        void sessionBridgeStore.updateSession(
          sessionId,
          {
            disabledTools: preservedDisabled,
          },
          currentSessionState,
        );
      };

      const handleSelectNone = () => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const nextDisabled = new Set(disabledTools);
        for (const tool of candidateTools) nextDisabled.add(tool.name);
        void sessionBridgeStore.updateSession(
          sessionId,
          {
            disabledTools: Array.from(nextDisabled),
          },
          currentSessionState,
        );
      };

      const trigger = h(
        'button',
        {
          type: 'button',
          className: 'dsh-host-bridge-hint',
          'data-dsh-host-bridge-hint': 'true',
          'data-surface': surface,
          'data-preset': presetId,
          'data-provider': currentProvider,
          'data-bridge-mode': key,
          'data-bridge-enabled': String(bridgeActive),
          'aria-haspopup': Menu ? 'menu' : undefined,
          'aria-expanded': Menu ? String(menuOpen) : undefined,
          'aria-label': translate('trigger.aria', { label }),
          title: !Menu && !Tooltip ? detail : undefined,
          onClick: () => {
            if (Menu) {
              setMenuOpen((prev) => !prev);
            } else {
              handleToggleChange(!sessionBridgeEnabled);
            }
          },
        },
        h(
          'span',
          { className: 'dsh-host-bridge-hint-icon', 'aria-hidden': 'true' },
          h(BridgeIcon, { muted }),
        ),
        h('span', { className: 'dsh-host-bridge-hint-text' }, label),
        Menu
          ? h(
              'span',
              { className: 'dsh-host-bridge-hint-chevron', 'aria-hidden': 'true' },
              ChevronDownIcon
                ? h(ChevronDownIcon)
                : h(
                    'svg',
                    {
                      viewBox: '0 0 12 12',
                      fill: 'none',
                      stroke: 'currentColor',
                      strokeWidth: '1.5',
                      strokeLinecap: 'round',
                      strokeLinejoin: 'round',
                    },
                    h('path', { d: 'M3 4.5L6 7.5L9 4.5' }),
                  ),
            )
          : null,
      );

      const anchor =
        Tooltip && !menuOpen
          ? h(
              Tooltip,
              { label: detail, side: surface === 'hero' ? 'bottom' : 'top', portal: true },
              trigger,
            )
          : trigger;

      const placeHint = (content) => surface === 'hero'
        ? h('div', { className: 'dsh-host-bridge-hero-entry' }, content)
        : content;
      if (!Menu) return placeHint(anchor);

      const SwitchControl = Switch || FallbackSwitch;
      const hostContextName = translate('menu.item.hostContext.name');
      const hostContextSection = hostContextSupported
        ? h(
            'div',
            {
              className: 'dsh-host-bridge-context-card',
              'data-dsh-bridge-cap': 'hostContext',
              'data-disabled': String(itemsDisabled),
            },
            h(
              'div',
              { className: 'dsh-host-bridge-context-row' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-body' },
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-top' },
                  h('span', { className: 'dsh-host-bridge-cap-name' }, hostContextName),
                ),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-desc' },
                  translate('menu.item.hostContext.desc'),
                ),
                h(
                  'div',
                  { className: 'dsh-host-bridge-context-meta' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-host-bridge-preview-toggle',
                      'data-dsh-bridge-context-preview-toggle': 'true',
                      'aria-expanded': String(contextPreviewOpen),
                      onClick: () => setContextPreviewOpen((prev) => !prev),
                    },
                    contextPreviewOpen
                      ? translate('menu.item.hostContext.previewHide')
                      : translate('menu.item.hostContext.previewShow'),
                  ),
                ),
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-switch' },
                h(SwitchControl, {
                  checked: bridgeActive && hostContextEnabled,
                  disabled: itemsDisabled,
                  label: translate('menu.item.switchAria', { name: hostContextName }),
                  onChange: handleHostContextToggle,
                }),
              ),
            ),
            contextPreviewOpen
              ? h(
                  'pre',
                  {
                    className: 'dsh-host-bridge-context-preview',
                    'data-dsh-bridge-context-preview': 'true',
                  },
                  hostContextPreview ||
                    (loadingTools
                      ? translate('menu.tools.loading')
                      : translate('menu.item.hostContext.previewEmpty')),
                )
              : null,
          )
        : null;

      const toolItems = candidateTools.map((tool) => {
        const checked = bridgeActive && !disabledToolSet.has(tool.name);
        const catLabel = translate(`menu.cat.${tool.category || 'other'}`);
        return h(
          'div',
          {
            key: tool.name,
            className: 'dsh-host-bridge-cap-item',
            'data-dsh-bridge-tool': tool.name,
            'data-disabled': String(itemsDisabled),
          },
          h(
            'div',
            { className: 'dsh-host-bridge-cap-body' },
            h(
              'div',
              { className: 'dsh-host-bridge-cap-top' },
              h(
                'span',
                { className: 'dsh-host-bridge-cap-name', 'data-mono': 'true', title: tool.name },
                tool.name,
              ),
              catLabel
                ? h('span', { className: 'dsh-host-bridge-cap-tag' }, catLabel)
                : null,
            ),
            tool.description
              ? h(
                  'span',
                  { className: 'dsh-host-bridge-cap-desc', title: tool.description },
                  tool.description,
                )
              : null,
          ),
          h(
            'span',
            { className: 'dsh-host-bridge-cap-switch' },
            h(SwitchControl, {
              checked,
              disabled: itemsDisabled,
              label: translate('menu.item.switchAria', { name: tool.name }),
              onChange: (next) => handleToolToggle(tool.name, next),
            }),
          ),
        );
      });

      const popoverBody = h(
        'div',
        {
          className: 'dsh-host-bridge-popover',
          'data-dsh-host-bridge-popover': 'true',
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'dsh-host-bridge-popover-header' },
          h(
            'span',
            { className: 'dsh-host-bridge-popover-title' },
            h(
              'span',
              { className: 'dsh-host-bridge-hint-icon', 'aria-hidden': 'true' },
              h(BridgeIcon, { muted }),
            ),
            translate('menu.title'),
          ),
          h(SwitchControl, {
            checked: bridgeActive,
            disabled: toggleDisabled,
            label: translate('menu.toggle.label'),
            onChange: handleToggleChange,
          }),
        ),
        h('div', { className: 'dsh-host-bridge-popover-sep', role: 'separator' }),
        !globalEnabled
          ? h('p', { className: 'dsh-host-bridge-empty' }, translate('menu.toggle.desc.global_off', params))
          : presetId === 'minimal'
            ? h('p', { className: 'dsh-host-bridge-empty' }, translate('menu.toggle.desc.minimal', params))
            : h(
                React.Fragment,
                null,
                hostContextSection,
                h('div', { className: 'dsh-host-bridge-popover-sep', role: 'separator' }),
                h(
                  'div',
                  { className: 'dsh-host-bridge-section-head' },
                  h(
                    'span',
                    { className: 'dsh-host-bridge-section-title' },
                    translate('menu.section.tools'),
                    h(
                      'span',
                      { className: 'dsh-host-bridge-section-count' },
                      translate('menu.section.count', {
                        enabled: bridgeActive ? enabledToolsCount : 0,
                        total: candidateTools.length,
                      }),
                    ),
                  ),
                  h(
                    'span',
                    { className: 'dsh-host-bridge-section-actions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-host-bridge-link-btn',
                        disabled: itemsDisabled || candidateTools.length === 0 || enabledToolsCount === candidateTools.length,
                        onClick: handleSelectAll,
                      },
                      translate('menu.action.all'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-host-bridge-link-btn',
                        disabled: itemsDisabled || candidateTools.length === 0 || enabledToolsCount === 0,
                        onClick: handleSelectNone,
                      },
                      translate('menu.action.none'),
                    ),
                  ),
                ),
                h(
                  'div',
                  {
                    className: 'dsh-host-bridge-cap-list',
                    'data-dsh-bridge-cap-list': 'true',
                  },
                  planModeActive
                    ? h('p', { className: 'dsh-host-bridge-empty' }, translate('menu.tools.planMode'))
                    : null,
                  ...toolItems,
                  !supportsMcpServers
                    ? h(
                        'p',
                        { className: 'dsh-host-bridge-empty' },
                        translate('menu.tools.mcpUnsupported', params),
                      )
                    : loadingTools && candidateTools.length === 0
                      ? h('p', { className: 'dsh-host-bridge-empty' }, translate('menu.tools.loading'))
                      : sessionTools !== undefined && candidateTools.length === 0
                        ? h('p', { className: 'dsh-host-bridge-empty' }, translate('menu.tools.empty'))
                        : null,
                ),
              ),
        errorMessage
          ? h(
              'p',
              { className: 'dsh-host-bridge-popover-error', role: 'alert' },
              translate('menu.error.updateFailed', { reason: errorMessage }),
            )
          : null,
        h(
          'p',
          { className: 'dsh-host-bridge-popover-note' },
          !supportsSystemPromptAppend && (!sessionBridgeEnabled || !hostContextEnabled)
            ? `${translate('menu.note.nextTurn')} ${translate('menu.note.contextFallback')}`
            : translate('menu.note.nextTurn'),
        ),
      );

      const menu = h(
        Menu,
        {
          open: menuOpen,
          anchor,
          onClose: () => setMenuOpen(false),
          side: surface === 'hero' ? 'bottom' : 'top',
          align: 'start',
          portal: true,
          listClassName: 'dsh-host-bridge-menu',
        },
        popoverBody,
      );
      return placeHint(menu);
    }

    function createDefaultPresetStore() {
      let currentDefault = 'standard';
      let inFlight = null;
      let listPresetsFn = null;
      const listeners = new Set();
      const notify = () => {
        for (const cb of listeners) {
          try { cb(); } catch {}
        }
      };
      const load = () => {
        if (inFlight) return inFlight;
        if (typeof listPresetsFn !== 'function') return Promise.resolve(currentDefault);
        inFlight = Promise.resolve()
          .then(() => listPresetsFn())
          .then((res) => {
            if (res && res.ok && Array.isArray(res.value?.presets)) {
              const found = res.value.presets.find((p) => p?.isDefault)?.id || res.value.presets[0]?.id;
              if (typeof found === 'string' && found && found !== currentDefault) {
                currentDefault = found;
                notify();
              }
            }
            return currentDefault;
          })
          .catch(() => currentDefault)
          .finally(() => {
            inFlight = null;
          });
        return inFlight;
      };
      return {
        setLoader: (fn) => {
          listPresetsFn = typeof fn === 'function' ? fn : null;
          if (listPresetsFn) void load();
        },
        getSnapshot: () => currentDefault,
        subscribe: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        load,
      };
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'modelDirectories'],
      apply(ctx) {
        const driversStore = createDriversStore();
        const sessionBridgeStore = createSessionBridgeStore();
        const defaultPresetStore = createDefaultPresetStore();
        driversStore.refresh();

        if (typeof ctx.inject === 'function') {
          ctx.inject(['remote.agentPresets'], (presetCtx) => {
            const list = presetCtx.remote?.agentPresets?.list;
            defaultPresetStore.setLoader(list);
            presetCtx.effect(() => () => {
              defaultPresetStore.setLoader(null);
            }, 'dsh-external-host-bridge: agentPresets loader');
          });

          ctx.inject(['remote'], (remoteCtx) => {
            if (typeof remoteCtx.remote?.$on !== 'function') return;
            remoteCtx.effect(() => {
              const offAdapters = remoteCtx.remote.$on('llm/adapters-updated', () => {
                driversStore.refresh();
              });
              const offModels = remoteCtx.remote.$on('llm/models-updated', () => {
                driversStore.refresh();
              });
              const offSettings = remoteCtx.remote.$on('settings/document-updated', (ns) => {
                if (ns === 'agent-preset-registry') defaultPresetStore.load();
              });
              return () => {
                try { offAdapters?.(); } catch {}
                try { offModels?.(); } catch {}
                try { offSettings?.(); } catch {}
              };
            }, 'dsh-external-host-bridge: remote refresh');
          });
        }

        ctx.effect(() => {
          if (typeof ctx.on !== 'function') return;
          return ctx.on('connection/reset', () => {
            driversStore.refresh();
            defaultPresetStore.load();
          });
        }, 'dsh-external-host-bridge: connection reset refresh');

        ctx.effect(
          () => ctx.locale.register(LOCALE_NS, DICTIONARIES),
          'dsh-external-host-bridge: hint dictionaries',
        );

        const makeInject = (surface) => (sessionId) => {
          const sessions = ctx.sessions;
          const models = ctx.modelDirectories;
          const available = Boolean(sessionId) && sessions.subagentAddress(sessionId) === undefined;
          const directory = available ? models.directoryFor(sessionId) : null;
          return {
            surface,
            sessionId,
            available,
            directory: directory ? directory.store : null,
            sessionsListStore: sessions.list,
            driversStore,
            sessionBridgeStore,
            defaultPresetStore,
            loadDirectory: () => {
              if (directory) directory.load().catch(() => {});
            },
            loadDefaultPreset: () => {
              defaultPresetStore.load();
            },
          };
        };

        ctx.slots.inject('conversation.hero.options', () =>
          ctx.slots.register(
            {
              name: 'conversation.hero.options',
              id: 'dsh-external-host-bridge/hero-preset-hint',
              order: -10,
              locale: LOCALE_NS,
              inject: makeInject('hero'),
            },
            PresetBridgeHint,
          ),
        );

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'dsh-external-host-bridge/composer-preset-hint',
              order: -10,
              locale: LOCALE_NS,
              inject: makeInject('composer'),
            },
            PresetBridgeHint,
          ),
        );
      },
    };
  },
});
