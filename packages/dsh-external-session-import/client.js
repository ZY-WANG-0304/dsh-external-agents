window.__ModuleLoader__.load({
  id: 'dsh-external-session-import',
  factory(require) {
    const { createElement: h, Fragment, useMemo, useEffect, useLayoutEffect, useId, useRef, useState } = require('react');
    const { createPortal } = require('react-dom');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    const {
      Button,
      IconCheckOutlineRegular,
      IconCloseOutlineRegular,
      IconDownloadOutlineRegular,
      IconLoadingOutlineRegular,
      Modal,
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
      '.dsh-import-project-path{display:block;min-width:0;max-width:100%;direction:rtl;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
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
      '.dsh-import-session small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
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
      '.dsh-import-eye{display:inline-flex;align-items:center;gap:5px}.dsh-import-eye{margin-left:auto;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap}.dsh-import-eye[aria-pressed=true]{color:var(--dsw-alias-brand-primary)}.dsh-import-provider-name{flex:1}.dsh-import-brand{display:inline-flex;width:16px;height:16px;align-items:center;justify-content:center;flex:none}.dsh-import-spinner{display:inline-block;flex:none;width:14px;height:14px;color:var(--dsw-alias-label-secondary);animation:dsh-import-turn .85s linear infinite}@keyframes dsh-import-turn{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.dsh-import-spinner{animation:none}}',
      '.dsh-import-project-list .dsh-import-items,.dsh-import-sessions{gap:0;overflow-anchor:none}.dsh-import-project{box-sizing:border-box;flex:none;min-height:76px;height:76px;overflow:auto}.dsh-import-row{box-sizing:border-box;min-height:64px;height:64px;flex:none;overflow:clip}.dsh-import-project-btn{min-height:100%}',
      '.dsh-import-heading-spacer{margin-left:auto}',
      '@media(max-width:520px){.dsh-import-header{padding:14px 12px 12px 16px}.dsh-import-footer{flex-wrap:wrap;padding:12px 16px}.dsh-import-summary{width:100%}.dsh-import-row{flex-wrap:wrap}}',
      '.dsh-import-columns{grid-template-columns:minmax(152px,25%) minmax(0,1fr);grid-template-rows:minmax(0,1fr);gap:16px;padding:12px 16px}.dsh-import-provider-list,.dsh-import-browser{border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,8px);overflow:hidden}.dsh-import-browser{display:grid;grid-template-columns:minmax(0,37%) minmax(0,1fr);min-width:0;min-height:0}.dsh-import-provider-row{flex:none}.dsh-import-project-list .dsh-import-project{min-height:64px;height:64px}.dsh-import-session-list .dsh-import-row,.dsh-import-group{box-sizing:border-box;height:52px;min-height:52px}.dsh-import-compact-groups .dsh-import-group{height:26px;min-height:26px}.dsh-import-group{display:flex;align-items:center;padding:0 10px;gap:7px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l3)}.dsh-import-group-name{font-size:12px;line-height:18px;font-weight:400;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dsh-import-group small{font-size:11px;color:var(--dsw-alias-label-tertiary)}.dsh-import-group button{margin-left:auto}.dsh-import-origin{display:inline-flex;align-items:center;flex:none}.dsh-import-child label{align-items:center}.dsh-import-child:has(.dsh-import-error) .dsh-import-session small:not(.dsh-import-error){display:none}.dsh-import-child .dsh-import-error{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.dsh-import-session-list .dsh-import-items{gap:0;overflow-anchor:none}.dsh-import-session-title{-webkit-line-clamp:1}.dsh-import-group .dsh-import-error{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dsh-import-project-btn{justify-content:center}.dsh-import-project{align-items:center}',
      '@media(max-width:640px){.dsh-import-columns{grid-template-columns:64px minmax(0,1fr);gap:6px;padding:8px 6px}.dsh-import-browser{grid-template-columns:minmax(84px,34%) minmax(0,1fr)}.dsh-import-provider-name,.dsh-import-provider-row .dsh-import-count{display:none}.dsh-import-provider-list .dsh-import-items{padding:4px 2px}.dsh-import-provider-row{padding:4px;gap:4px}.dsh-import-provider .dsh-import-spinner{position:absolute;right:0;bottom:0;width:10px;height:10px}.dsh-import-provider{position:relative;min-width:16px}.dsh-import-provider-list .dsh-import-list-heading label{font-size:0;gap:0}.dsh-import-heading-spacer,.dsh-import-project-list .dsh-import-result{display:none}.dsh-import-list-heading{padding:0 6px;gap:3px}.dsh-import-eye{font-size:10px}.dsh-import-provider-list>.dsh-import-list-heading{justify-content:center}.dsh-import-provider-list .dsh-import-result{font-size:10px}.dsh-import-group{padding:0 3px;gap:3px}.dsh-import-group button{font-size:10px}.dsh-import-row,.dsh-import-project{padding:4px}.dsh-import-list-heading label{white-space:nowrap}.dsh-import-project-list .dsh-import-eye{font-size:0}.dsh-import-project-list .dsh-import-eye svg{width:16px}.dsh-import-row-actions{flex:none}.dsh-import-session small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dsh-import-session{min-width:0}.dsh-import-row button{white-space:nowrap}.dsh-import-row{flex-wrap:nowrap}}',
      '.dsh-import-destination{position:relative;margin-left:auto;max-width:61%;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-import-destination>button{display:flex;align-items:center;gap:4px;max-width:100%;background:none;border:0;color:inherit;font:inherit;cursor:pointer;border-radius:5px;padding:2px 5px}',
      '.dsh-import-destination>button span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-import-menu:not(:popover-open){display:none}',
      '.dsh-import-menu{position:fixed;inset:auto;margin:0;box-sizing:border-box;display:flex;flex-direction:column;gap:1px;width:min(308px,90vw);padding:5px;border:0;border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-1,Canvas));backdrop-filter:var(--dsw-menu-backdrop-filter,none);color:var(--dsw-alias-label-primary);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,0 0 0 0.5px var(--dsw-alias-border-l2,var(--dsw-alias-border-l3,rgba(128,128,128,.25))),0 8px 28px rgba(0,0,0,.14));overflow-y:auto;overflow-x:hidden;font-family:var(--dsw-font-family,inherit);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
      '.dsh-import-menu button{display:flex;align-items:center;gap:8px;width:100%;min-height:30px;padding:5px 8px;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:18px;border:none;text-align:left;cursor:pointer;border-radius:var(--dsw-radius-md,8px);outline:none;transition:background-color .12s ease}',
      '.dsh-import-menu button:hover,.dsh-import-menu button:focus-visible,.dsh-import-destination>button:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-import-menu button:focus-visible{outline:1.5px solid transparent;box-shadow:inset 0 0 0 1.5px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}',
      '.dsh-import-menu-sep{height:0;margin:3px 6px;border-top:0.5px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l3))}',
      '.dsh-import-menu strong{display:block;padding:4px 8px 2px;font-size:11px;line-height:15px;font-weight:500;color:var(--dsw-alias-label-tertiary);user-select:none}',
      '.dsh-import-menu-copy{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:1px}',
      '.dsh-import-menu-title{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px;font-weight:400;color:var(--dsw-alias-label-primary)}',
      '.dsh-import-menu button[aria-pressed=true] .dsh-import-menu-title{font-weight:500}',
      '.dsh-import-menu-path{display:block;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-import-menu-tail{display:inline-flex;align-items:center;gap:6px;flex:none;margin-left:auto}',
      '.dsh-import-menu-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;color:var(--dsw-alias-label-primary)}',
      '.dsh-import-menu-badge{flex:none;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);font-size:10.5px;line-height:15px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '@media(hover:hover){.dsh-import-project:not(:hover) .dsh-import-optional:not(:focus-within):not(:has(:popover-open)){opacity:0}}',
      '.dsh-import-project-list .dsh-import-project{position:relative;gap:6px;padding:5px 6px 5px 25px;box-sizing:border-box;height:56px;min-height:56px}',
      '.dsh-import-project-list .is-directory{padding-left:44px;height:50px;min-height:50px}',
      '.dsh-import-project.is-directory:before{content:"";position:absolute;left:30px;top:-2px;bottom:0;border-left:1px solid var(--dsw-alias-border-l3)}',
      '.dsh-import-expand{position:absolute;left:2px;display:grid;place-items:center;width:22px;height:26px;border:0;background:none;cursor:pointer;color:var(--dsw-alias-label-secondary);padding:0}',
      '.dsh-import-expand[aria-expanded=true] svg{transform:rotate(90deg)}.dsh-import-project-title{max-width:100%}',
      '.dsh-import-project-title small{flex:none;font-weight:400;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-import-destination{flex:none}.dsh-import-destination>button{font-size:15px;font-weight:600;line-height:20px;letter-spacing:1px}',
      '.dsh-import-project:has(.dsh-import-error){height:68px;min-height:68px}',
      '@media(max-width:760px){.dsh-import-browser{grid-template-columns:minmax(0,46%) minmax(0,1fr)}.dsh-import-project-list .dsh-import-project{gap:4px;padding-right:1px;padding-left:18px}.dsh-import-project-list .is-directory{padding-left:27px}.dsh-import-project.is-directory:before{left:17px}.dsh-import-expand{left:0;width:17px}.dsh-import-project-title small{display:none}}',
    ].join('');

    function spinner() {
      return h(IconLoadingOutlineRegular, { className: 'dsh-import-spinner', size: 14, role: 'status',
        'aria-label': document.documentElement.lang.startsWith('zh') ? '扫描中' : 'Scanning' });
    }

    function Eye({ open }) {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
        h('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z' }),
        h('circle', { cx: 12, cy: 12, r: 3 }), !open && h('path', { d: 'M3 3l18 18' }));
    }

    function ProviderIcon({ item }) {
      const uid = useId();
      let Glyph;
      try { Glyph = require('dsh-external-agent-providers').EngineGlyph; } catch {}
      return h('span', { className: 'dsh-import-brand', 'aria-hidden': true },
        Glyph ? h(Glyph, { driver: item, engineKey: item.iconKey, uid }) :
          item.iconUrl ? h('img', { src: item.iconUrl, width: 16, height: 16, alt: '' }) : item.displayName.slice(0, 1));
    }

    function visibleAnchor(element) {
      if (!element) return null;
      const top = element.getBoundingClientRect().top + element.clientTop;
      for (const row of element.children) {
        const rect = row.getBoundingClientRect();
        if (row.dataset.cursor && rect.bottom > top) {
          return {cursor: JSON.parse(row.dataset.cursor), offset: rect.top - top};
        }
      }
      return null;
    }

    function useCursorList(pane, versions, showInvalid, treeOptions = '{}') {
      const element = useRef(null);
      const restore = useRef(null);
      const pending = useRef(false);
      const [navigation, navigate] = useState(null);
      const [page, setPage] = useState({rows:[], before:false, after:false});
      const [failure, setFailure] = useState('');
      const handled = useRef(null);
      useEffect(() => {
        const controller = new AbortController();
        const explicit = navigation !== handled.current;
        const anchor = explicit ? navigation : visibleAnchor(element.current);
        pending.current = true;
        const keys = JSON.parse(versions).map(([key]) => key);
        request('scan/view', {body:{keys,pane,showInvalid,cursor:anchor?.cursor,...JSON.parse(treeOptions)},signal:controller.signal})
          .then(result => {
            if (controller.signal.aborted) return;
            handled.current = navigation;
            const latest = explicit && navigation?.jump ? navigation : visibleAnchor(element.current);
            const latestKey = JSON.stringify(latest?.cursor);
            if (latest && !latest.jump && latestKey !== JSON.stringify(anchor?.cursor) &&
                !result.rows.some(row => JSON.stringify(row.cursor) === latestKey)) {
              // Keep the visible window mounted while seeking the user's newer position.
              navigate(latest);
              return;
            }
            restore.current = latest;
            setFailure('');
            setPage(result);
          }).catch(err => {
            if (!controller.signal.aborted) { pending.current = false; setFailure(err.message); }
          });
        return () => controller.abort();
      }, [versions,showInvalid,navigation,treeOptions]);

      useLayoutEffect(() => {
        const anchor = restore.current;
        const root = element.current;
        if (root && anchor) {
          const key = JSON.stringify(anchor.cursor);
          const rows = Array.from(root.children);
          // A directory is a top-level row when its destination has no other children.
          const row = rows.find(n => n.dataset.cursor === key) ?? (anchor.cursor?.directory &&
            rows.find(n => n.dataset.cursor === JSON.stringify({path:anchor.cursor.path})));
          if (row) root.scrollTop += row.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientTop - anchor.offset;
          else if (anchor.jump) root.scrollTop = 0;
        }
        pending.current = false;
      }, [page]);

      function onScroll() {
        const root = element.current;
        if (!root || pending.current) return;
        if ((page.before && root.scrollTop < 128) ||
            (page.after && root.scrollHeight - root.scrollTop - root.clientHeight < 160)) {
          const anchor = visibleAnchor(root);
          if (anchor) { pending.current = true; navigate(anchor); }
        }
      }

      function jump(cursor) {
        pending.current = true;
        navigate({cursor,offset:cursor?.id != null ? (element.current?.clientHeight ?? 0) / 3 : 0,jump:true});
      }
      return {element,page,onScroll,jump,failure};
    }

    function compactPath(rawPath, maxChars = 40) {
      const path = String(rawPath || '');
      if (path.length <= maxChars) return path;
      const slash = path.includes('\\') && !path.includes('/') ? '\\' : '/';
      const trimmed = path.replace(/[\\/]+$/, '') || path;
      const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
      if (lastSep <= 0) return path;
      const tail = trimmed.slice(lastSep);
      if (tail.length >= maxChars - 3) return '…' + tail.slice(-(maxChars - 1));
      const headBudget = maxChars - tail.length - 1;
      const head = trimmed.slice(0, headBudget).replace(/[\\/]+$/, '');
      return (head || slash) + '…' + tail;
    }

    // Catalog paths can be shared by several workspaces. Keep each source's
    // explicit destination together, projecting only paths for catalog queries.
    function chooseDestination(previous, sourcePath, target, id) {
      return new Map(previous).set(sourcePath, { target, id });
    }

    function importDestination(row, choices, byPath, scopedId) {
      const choice = choices.get(row.path);
      const target = choice?.target ?? row.target;
      const workspaceId = scopedId ?? choice?.id ?? byPath.get(target)?.[0]?.id;
      return { target, workspaceId, manual: !!choice };
    }

    function Destination({ group, byPath, selectedWorkspace, value, change, disabled, t }) {
      const menu = useRef(null);
      const id = useId();
      const plan = group.plan;
      const target = value ?? plan.target;
      const keep = target === group.path ? t('Keep as separate workspace', '保持独立工作区') : t('Use as separate workspace', '作为独立工作区');
      const others = [...byPath.keys()].filter(path => path !== group.path && !plan.candidates.includes(path));
      const own = byPath.get(group.path) ?? [];
      if (target === group.path && own.length < 2 && !plan.candidates.length && !others.length) return null;
      const current = selectedWorkspace(target, group.path);
      const sharedTarget = byPath.get(target)?.length > 1;
      const action = t('Choose destination workspace for ', '选择导入工作区 · ') + group.title;
      const label = target === group.path
        ? (plan.missing ? t('Choose workspace', '选择工作区') : current?.title || keep)
        : (plan.missing ? t('History only · ', '仅历史 · ') : t('Merge into ', '合并到 ')) +
          (current?.title || target.split(/[\\/]/).pop() || target);
      const hint = plan.missing ? t('Choose a workspace to import history only.', '原目录不可用，选择工作区后仅导入历史。') : plan.main ? t('Git worktree of ', 'Git 工作树所属仓库 ') + plan.main : group.path;
      function open(event) {
        event.preventDefault();
        const node = menu.current;
        if (node.matches(':popover-open')) return node.hidePopover();
        const box = event.currentTarget.getBoundingClientRect();
        node.showPopover();
        const above = box.top > innerHeight - box.bottom;
        node.style.maxHeight = Math.min(340, (above ? box.top : innerHeight - box.bottom) - 12) + 'px';
        node.style.left = Math.max(5, box.right - node.offsetWidth) + 'px';
        node.style.top = (above ? box.top - node.offsetHeight - 4 : box.bottom + 4) + 'px';
        node.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
      }
      function options(path) {
        const matches = byPath.get(path);
        if (!matches?.length) return option(path);
        if (matches.length === 1) return option(path, matches[0]);
        return matches.map(w => option(path, w, true));
      }
      function option(path, dest, shared = false) {
        const recommended = path === plan.target && path !== group.path && !shared;
        const selected = target === path && dest?.id === current?.id;
        const isOwn = path === group.path && !shared;
        const pathText = compactPath(path, recommended || selected ? 30 : 40);
        const title = isOwn ? keep : dest?.title || path.split(/[\\/]/).pop() || path;
        const shortId = shared && dest.id.slice(0, 8);
        const displayId = shared && byPath.get(path).some(w => w.id !== dest.id && w.id.startsWith(shortId)) ? dest.id : shortId;
        return h('button', { key:dest?.id ?? path, type:'button', title:shared ? path + ' · ' + dest.id : recommended ? hint : path,
          'aria-pressed':selected, onClick:() => { menu.current.hidePopover(); change(path, dest?.id); } },
          h('span', { className: 'dsh-import-menu-copy' },
            h('span', { className: 'dsh-import-menu-title' }, title),
            !isOwn && h('span', { className: 'dsh-import-menu-path' }, shared ? 'ID ' + displayId + ' · ' + compactPath(path, 26) : pathText)),
          (recommended || selected) && h('span', { className: 'dsh-import-menu-tail' },
            recommended && h('span', { className: 'dsh-import-menu-badge' }, t('Suggested', '推荐')),
            selected && h('span', { className: 'dsh-import-menu-check', 'aria-hidden': true },
              h(IconCheckOutlineRegular, { size: 14 }))));
      }
      return h('div',{className:'dsh-import-destination' + (!sharedTarget && own.length < 2 && !plan.main && !plan.missing && !value ? ' dsh-import-optional' : '')},
        h('button',{type:'button',disabled,onClick:open,'aria-label':action,popoverTarget:id,popoverTargetAction:'show','aria-controls':id,title:sharedTarget ? action : label + ' · ' + target + '\n' + hint},
          h('span',{'aria-hidden':true},'···')),
        h('div',{popover:'auto',ref:menu,id,className:'dsh-import-menu'},
          own.length > 1 && h('strong', null, t('Import into an existing workspace', '导入到已有工作区')),
          options(group.path),
          (plan.candidates.length > 0 || others.length > 0) && h('div', { className: 'dsh-import-menu-sep', role: 'separator' }),
          plan.candidates.length > 0 && h('strong',null,t('Group into related workspace','归入关联工作区')),
          plan.candidates.map(options),
          plan.candidates.length > 0 && others.length > 0 && h('div', { className: 'dsh-import-menu-sep', role: 'separator' }),
          others.length > 0 && h('strong',null,plan.candidates.length > 0 ? t('Group into another workspace','归入其他工作区') : t('Group into workspace','归入工作区')),
          others.map(options)));
    }

    function ImportDialog({ initialSourceId, workspace, openSession, openWorkspace, close }) {
      const heading = useId();
      const [sources, setSources] = useState([]);
      const [located, setLocated] = useState(null);
      const [focusedPath, setFocusedPath] = useState('');
      const [workspaces, setWorkspaces] = useState([]);
      const historyPaths = useRef(new Set());
      const [choices, setChoices] = useState(new Map());
      const overrides = useMemo(() => new Map([...choices].map(([path, choice]) => [path, choice.target])), [choices]);
      const byPath = useMemo(() => {
        const index = new Map();
        for (const w of workspaces) {
          if (!index.has(w.path)) index.set(w.path, []);
          index.get(w.path).push(w);
        }
        return index;
      }, [workspaces]);
      function selectedWorkspace(path, sourcePath) {
        const id = workspace?.workspaceId ?? choices.get(sourcePath)?.id;
        const matches = byPath.get(path);
        return id ? matches?.find(w => w.id === id) : matches?.[0];
      }
      const [summary, setSummary] = useState({});
      const commands = useRef(Promise.resolve());
      const [pendingChoice, setPendingChoice] = useState(0);
      const allSourcesCheckbox = useRef(null);
      const allProjectsCheckbox = useRef(null);
      const [loading, setLoading] = useState('sources');
      const [error, setError] = useState('');
      const [progress, setProgress] = useState('');
      const work = useRef(null);
      const isChinese = document.documentElement.lang.toLowerCase().startsWith('zh');
      const t = (en, zh) => isChinese ? zh : en;
      const title = workspace
        ? t(`Import external sessions into “${workspace.displayTitle}”`, `导入外部会话到 「${workspace.displayTitle}」`)
        : t('Import external projects and sessions', '导入外部项目与会话');

      const description = workspace
        ? t(`Select sessions from other agents in this directory to import into the “${workspace.displayTitle}” workspace.`,
          `选择其他 Agent 在此目录下的历史会话，导入到「${workspace.displayTitle}」工作区。`)
        : [...byPath.values()].some(matches => matches.length > 1)
          ? t('If several workspaces share a directory, use “···” beside the project to choose where to import its sessions.', '会话默认导入同目录的工作区。如需切换，点击项目旁的“···”。')
          : t('Existing workspaces are reused by directory.', '同目录的工作区会自动复用。');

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

      const scans = useRef(new Map());
      const [showImported, setShowImported] = useState(true);
      const [showInvalid, setShowInvalid] = useState(false);


      function stopScan(id) {
        const scan = scans.current.get(id);
        if (!scan) return;
        scans.current.delete(id);
        clearTimeout(scan.timer);
        scan.controller?.abort();
        void request('scan/close', { body: { key: scan.key } }).catch(() => {});
      }

      async function refresh(id, force = false) {
        const scan = scans.current.get(id);
        if (!scan) return;
        if (force) delete scan.revision;
        clearTimeout(scan.timer);
        scan.controller?.abort();
        const controller = new AbortController();
        scan.controller = controller;
        const params = { source: id, key: scan.key, status: '1', resume: scan.started ? '1' : '0', revision: scan.revision ?? '' };
        if (workspace) params.workspaceId = workspace.workspaceId;
        await request('scan', { params, signal: controller.signal }).then(page => {
          if (controller.signal.aborted) return;
          scan.started = true;
          scan.timer = setTimeout(() => refresh(id), page.done ? 60000 : 200);
          if (page.unchanged) return;
          scan.revision = page.revision;
          updateSource(id, item => ({ ...item, scanning: !page.done, current: page.current,
            projectsError: page.error, revision: page.revision, bulk: page.bulk,
            chosenProjects: page.chosenProjects, chosenSessions: page.chosenSessions }));
        }).catch(err => {
          if (!controller.signal.aborted) updateSource(id, item => ({
            ...item, scanning: false, pendingProject: '', projectsError: err.message,
          }));
        });
      }

      function startScan(id) {
        if (scans.current.has(id)) return;
        const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        scans.current.set(id, { key });
        updateSource(id, item => ({ ...item, enabled: true, scanning: true, projectsError: '', revision: null }));
        scans.current.get(id).ready = refresh(id);
        for (const historyPath of historyPaths.current) choose(id, { historyPath, enabled:true });
      }

      useEffect(() => {
        void run('sources', async signal => {
          const [data, destinations] = await Promise.all([request('sources', { signal }), request('workspaces', { signal })]);
          setWorkspaces(destinations.workspaces);
          signal.throwIfAborted();
          const initial = data.sources.map(item => ({ ...item, projects: [], enabled: true, scanning: true }));
          setSources(initial);

          for (const item of initial) startScan(item.id);
        });
        return () => {
          work.current?.abort();
          for (const id of scans.current.keys()) stopScan(id);
        };
      }, [initialSourceId]);

      // A view cursor contains only ready sources; new discoveries invalidate the same window.
      const versions = JSON.stringify(sources.filter(item => item.enabled && item.revision != null)
        .map(item => [scans.current.get(item.id)?.key, item.revision]).filter(([key]) => key));
      const [collapsed, setCollapsed] = useState(new Set());
      const projectList = useCursorList('projects',versions,showInvalid,
        JSON.stringify({overrides:[...overrides],collapsed:[...collapsed]}));
      const sessionList = useCursorList('sessions',versions,showInvalid, JSON.stringify({hideImported:!showImported,overrides:[...overrides]}));
      useEffect(() => {
        const controller = new AbortController();
        const keys = JSON.parse(versions).map(([key]) => key);
        request('scan/view', {body:{keys,pane:'summary',showInvalid,overrides:[...overrides]},signal:controller.signal})
          .then(next => { if (!controller.signal.aborted) setSummary(next); })
          .catch(err => { if (!controller.signal.aborted) setError(err.message); });
        return () => controller.abort();
      }, [versions, overrides, showInvalid]);

      function jump(path, target = path) {
        setLocated(null);
        setFocusedPath(path);
        sessionList.jump({path:target});
      }

      function chooseAcross(change) {
        for (const item of sources) if (item.enabled) choose(item.id, change);
      }

      function choose(id, change) {
        const scan = scans.current.get(id);
        if (!scan) return;
        setPendingChoice(n => n + 1);
        commands.current = commands.current.then(async () => {
          await scan.ready;
          if (scans.current.get(id) !== scan) return;
          await request('scan/select', { body: { key: scan.key, ...change } });
          await refresh(id, true);
        }).catch(err => setError(err.message)).finally(() => setPendingChoice(n => n - 1));
      }

      function toggleSources(ids, checked) {
        for (const id of ids) {
          if (checked) startScan(id);
          else {
            stopScan(id);
            updateSource(id, item => ({ ...item, enabled: false, scanning: false, projectsLoaded: false, total: 0, eligible: 0, chosenProjects: 0, chosenSessions: 0, selectFuture: false,
              projects: item.projects.filter(p => p.workspaceId || p.results.size).map(p => ({
                ...p, visible: false, mode: null, sessions: [],
              })), focus: null, current: '', more: false, projectsError: '' }));
          }
        }
      }

      function changeFilter() {
        setShowInvalid(!showInvalid);
        projectList.jump(null);
        sessionList.jump(null);
      }

      function describeError(error) {
        switch (error.code) {
          case 'empty-session':
            return t('This session has no text messages to import.', '这条会话没有可导入的文本消息。');
          case 'invalid-path':
            return t('The original directory is unavailable on this Harness host.', '来源目录在此 Harness 主机上不可用。');
          case 'project-changed':
            return t('Project changed. Reopen the import dialog.', '项目归属已变化，请重新打开导入窗口。');
          case 'workspace-mismatch':
            return t('The session belongs to a different directory.', '这条会话的工作目录与项目目录不同。');
          default:
            return error.message;
        }
      }

      const saving = loading === 'import';
      const chosenInActive = summary.chosen || 0;
      const eligibleInActive = summary.eligible || 0;
      const allChosenInActive = eligibleInActive > 0 && summary.full === eligibleInActive;
      const sourceById = new Map(sources.map(item => [item.id, item]));

      const allEntries = sources.flatMap(item => item.projects.map(project => ({ sourceId: item.id, sourceName: item.displayName, project })));
      const chosenCount = chosenInActive;
      const selectedCount = sources.reduce((sum,item) => sum + (item.chosenSessions || 0), 0);
      const scanCount = sources.filter(item => item.enabled).length;
      const allSourcesSelected = sources.length > 0 && sources.every(item => item.enabled);
      const someSourcesSelected = !allSourcesSelected && sources.some(item => item.enabled);

      useEffect(() => {
        if (allSourcesCheckbox.current) allSourcesCheckbox.current.indeterminate = someSourcesSelected;
      }, [someSourcesSelected]);
      useEffect(() => {
        if (allProjectsCheckbox.current) allProjectsCheckbox.current.indeterminate = chosenInActive > 0 && !allChosenInActive;
      }, [chosenInActive, allChosenInActive]);

      function confirm() {
        setLocated(null);
        void run('import', async signal => {
          await commands.current;
          const selectedSources = sources.filter(item => item.enabled && item.chosenProjects);
          const keys = selectedSources.map(item => scans.current.get(item.id).key);
          await request('scan/batch', { body:{keys}, signal });
          for (const item of selectedSources) {
            const key = scans.current.get(item.id)?.key;
            const call = (op, body) => request('scan/' + op, { body: { key, ...body }, signal });
            async function* selected(project) {
              let after = 0;
              while (true) {
                const { rows } = await call('selected', { after, project });
                if (!rows.length) return;
                for (const row of rows) yield row;
                after = rows.at(-1).cursor;
              }
            }
            for await (const row of selected()) {
              const projectId = row.id;
              const destination = importDestination(row, choices, byPath, workspace?.workspaceId);
              const update = change => updateSource(item.id, source => {
                const projects = [...source.projects];
                let index = projects.findIndex(p => p.id === projectId);
                if (index < 0) { index = projects.length; projects.push({ ...row, visible: false, sessions: [], results: new Map() }); }
                projects[index] = change(projects[index]);
                return { ...source, projects };
              });
              setProgress(item.displayName + ' · ' + row.title);
              try {
                for await (const session of selected(projectId)) {
                  let result;
                  try {
                    result = await request('import', { body: { source: item.id, sessionId: session.id, projectId, key, ...destination }, signal });
                    const { workspaceId, reusedWorkspace } = result;
                    update(p => ({ ...p, workspaceId, reusedWorkspace: p.reusedWorkspace ?? reusedWorkspace, importError: undefined }));
                    await call('select', { project: projectId, session: session.id, checked: false, imported: true });
                  } catch (err) {
                    signal.throwIfAborted();
                    result = { error: describeError(err), time: session.time };
                  }
                  update(p => ({ ...p, results: new Map(p.results).set(session.id, result) }));
                }
                await call('finishProject', { project: projectId });
              } catch (err) {
                signal.throwIfAborted();
                update(p => ({ ...p, importError: describeError(err) }));
              }
            }
            await call('finishBatch', {});
            await refresh(item.id, true);
          }
          setProgress('');
        });
      }

      const outcomes = allEntries.flatMap(({ project }) => [...project.results.values()]);
      const ready = new Set(allEntries.map(({project}) => project.workspaceId).filter(Boolean)).size;
      const reused = new Set(allEntries.filter(({project}) => project.reusedWorkspace).map(({project}) => project.workspaceId)).size;
      const grouped = outcomes.filter((result) => result.attached && result.existing).length;
      const imported = outcomes.filter((result) => result.sessionId && !result.existing).length;
      const existing = outcomes.filter((result) => result.existing && !result.attached).length;
      const failedEntries = [];
      for (const { sourceId, project } of allEntries) {
        if (!sourceById.get(sourceId)?.enabled) continue;
        for (const [id, result] of project.results) {
          if (result.error) failedEntries.push({ sourceId, project, id, result });
        }
        if (project.importError) failedEntries.push({ sourceId, project, result: project });
      }
      const failures = failedEntries.length;
      const retryCount = failures;

      function showFailure() {
        const next = (failedEntries.findIndex(entry => entry.result === located) + 1) % failures;
        const { sourceId, project, id, result } = failedEntries[next];
        const path = overrides.get(project.path) ?? project.target ?? project.path;
        setLocated(result);
        setFocusedPath(project.path);
        if (collapsed.has(path)) setCollapsed(new Set([...collapsed].filter(p => p !== path)));
        projectList.jump({ path, directory: project.path });
        sessionList.jump(id == null ? { path } : { path, source: sourceId, project: project.id, id, time: result.time });
      }

      const retry = failures > 0 && chosenCount > 0;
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

      function regroup(group, path, id) {
        setChoices(previous => chooseDestination(previous, group.path, path, id));
        setCollapsed(previous => {
          const next = new Set(previous);
          next.delete(path);
          return next;
        });
        if (group.plan.missing) {
          const enabled = path !== group.path;
          if (enabled) historyPaths.current.add(group.path);
          else historyPaths.current.delete(group.path);
          chooseAcross({ historyPath:group.path, enabled });
        }
        projectList.jump({path});
        jump(group.path, path);
      }

      function renderProject(group) {
        const branch = !!group.directories;
        const expanded = branch && !collapsed.has(group.path);
        const child = !!group.parent;
        const active = !branch && group.path === focusedPath;
        const name = byPath.get(group.path)?.length === 1 ? byPath.get(group.path)[0].title : undefined;
        const title = branch ? name || group.path.split(/[\\/]/).pop() || group.path : group.title;
        const toggle = () => setCollapsed(previous => {
          const next = new Set(previous);
          if (expanded) next.add(group.path);
          else next.delete(group.path);
          return next;
        });
        const select = e => {
          const checked = e.target.checked;
          if (branch) chooseAcross({destination:group.path, checked, overrides:[...overrides]});
          else chooseAcross({group:group.path, checked});
        };
        const classes = ['dsh-import-project', branch && 'is-branch', child && 'is-directory', active && 'is-focused'];
        return h('div', { key:JSON.stringify(group.cursor), 'data-cursor':JSON.stringify(group.cursor),
          className:classes.filter(Boolean).join(' ') },
          branch && h('button', {type:'button',className:'dsh-import-expand',onClick:toggle,
            'aria-expanded':expanded,'aria-label':(expanded ? t('Collapse ', '收起 ') : t('Expand ', '展开 ')) + title},
            h('svg',{width:14,height:14,viewBox:'0 0 16 16',fill:'none',stroke:'currentColor',strokeWidth:1.6},
              h('path',{d:'M6 3.5 10.5 8 6 12.5'}))),
          h('input', { type:'checkbox',className:'dsh-import-checkbox',
            'aria-label':(child ? t('Select directory ', '选择目录 ') : t('Select project ', '选择项目 ')) + title,
            checked:group.selected && group.full,ref:n => { if (n) n.indeterminate = group.selected && !group.full; },
            disabled:saving || group.invalid || !group.available,onChange:select }),
          h('button', { type:'button',className:'dsh-import-project-btn',title:group.path,
            onClick:() => jump(group.path, group.parent ?? group.path),'aria-pressed':active },
            h('span',{className:'dsh-import-project-title'},h('strong',null,title),
              branch && h('small',null,t(group.directories + ' directories',group.directories + ' 个目录')),
              group.members?.some(m => sourceById.get(m.source)?.current === m.project) ? spinner() : null),
            h('span',{className:'dsh-import-project-path'},h('bdi',{dir:'ltr'},group.path)),
            group.plan?.missing && h('small',{className:'dsh-import-error'},group.invalid ?
              t('Unavailable', '目录不可用') : t('History only','仅导入历史'))),
          !workspace && group.plan && h(Destination, {group, byPath, selectedWorkspace, t, disabled:saving || !group.pending,
            value:overrides.get(group.path), change:(path, id) => regroup(group,path,id) }));
      }

      function renderFeed(row) {
        if (row.header) {
          const g = row.group;
          const members = g.members.map(m => sourceById.get(m.source)?.projects.find(p => p.id === m.project));
          const ready = members.find(p => p?.workspaceId);
          const problem = members.find(p => p?.importError)?.importError || g.members.find(m => m.error)?.error;
          const shared = !workspace && byPath.get(g.path)?.length > 1;
          const targets = shared ? new Set(g.members.map(m => selectedWorkspace(g.path, m.path ?? g.path))) : null;
          const mixed = targets?.size > 1;
          const destination = selectedWorkspace(g.path, g.members[0]?.path ?? g.path)?.title || g.title;
          return h('div', { key: JSON.stringify(['group', g.path]), 'data-cursor':JSON.stringify(row.cursor), className: 'dsh-import-group', title: g.path },
            h('span', {className:'dsh-import-group-name'}, mixed ? t('Multiple destination workspaces', '分别导入多个工作区') : shared ? t(`Import into “${destination}”`, `导入到「${destination}」`) : destination), h('small', null, shared ? t(`(${g.count})`, `${g.count} 条会话`) : g.count),
            problem && h('small', {className:'dsh-import-error',title:problem}, problem),
            ready && !mixed && h(Button, { size:'sm', variant:'ghost', disabled:saving,
              onClick: () => run('opening', () => openWorkspace(ready.workspaceId)) }, t('Open workspace','打开工作区')));
        }
        const item = sourceById.get(row.source);
        if (!item?.enabled) return null;
        const directory = row.path?.split(/[\\/]/).filter(Boolean).pop() || row.path;
        const target = overrides.get(row.path) ?? row.cursor?.path ?? row.path;
        const dest = !workspace && byPath.get(target)?.length > 1 && selectedWorkspace(target, row.path);
        const metadata = [dest && (dest.title || dest.id), directory, row.updatedAt && formatDate(row.updatedAt)].filter(Boolean).join(' · ');
        const result = item.projects.find(p => p.id === row.project)?.results.get(row.id);
        const sessionId = result?.sessionId || row.importedId;
        return h('div', { key: JSON.stringify([row.source,row.project,row.id]), 'data-cursor':JSON.stringify(row.cursor), className:'dsh-import-row dsh-import-child', 'data-failed':result?.error && result === located ? '' : undefined, title:row.path },
          h('label', null, sessionId ? h(IconCheckOutlineRegular, {size:15}) :
            h('input', {type:'checkbox',className:'dsh-import-checkbox',checked:!!row.pick,disabled:saving || row.invalid || !!row.imported,
              onChange:e => choose(item.id,{project:row.project,session:row.id,checked:e.target.checked})}),
            h('span',{className:'dsh-import-origin',title:item.displayName,'aria-label':item.displayName},h(ProviderIcon,{item})),
            h('span',{className:'dsh-import-session'}, h('span',{className:'dsh-import-session-title'},row.title || t('Untitled','未命名会话')),
              metadata && h('small',null,metadata),
              result?.error && h('small',{className:'dsh-import-error',title:result.error}, result.error))),
          sessionId && h(Button,{size:'sm',variant:'ghost',onClick:()=>{openSession(sessionId);close();}},t('Open','打开')));
      }

      return h(Modal, {
        open: true,
        headless: true,
        title,
        className: 'dsh-import-modal',
        onClose() { if (!saving) close(); },
      }, h('div', { className: 'dsh-import-content' },
        h('header', { className: 'dsh-import-header' },
          h('div', { className: 'dsh-import-header-copy' },
            h('h2', { id: heading }, title),
            h('p', null, description)),
          h('button', { type: 'button', className: 'dsh-import-close', 'aria-label': t('Close dialog', '关闭弹窗'),
            onClick: close, disabled: saving }, h(IconCloseOutlineRegular, { size: 16, 'aria-hidden': true }))),
        h('div', { className: 'dsh-import-columns' },
          h('section', { className: 'dsh-import-list dsh-import-provider-list', 'aria-label': 'Provider' },
            h('div', { className: 'dsh-import-list-heading' },
              h('label', null, h('input', {
                ref: allSourcesCheckbox, type: 'checkbox', className: 'dsh-import-checkbox',
                'aria-label': t('Select all providers', '全选 Provider'),
                checked: allSourcesSelected, disabled: Boolean(loading) || !sources.length,
                onChange: (event) => toggleSources(sources.map(({ id }) => id), event.target.checked),
              }), 'Provider'),
              sources.length ? h('span', { className: 'dsh-import-result' }, `${scanCount}/${sources.length}`) : null,
            ),
            h('div', { className: 'dsh-import-items', 'aria-busy': loading === 'sources' },
              sources.map((item) => {
                const itemChosen = item.chosenProjects || 0;
                const itemHasError = Boolean(item.projectsError || item.projects.some((project) =>
                  project.importError || [...project.results.values()].some((result) => result.error)));
                return h('div', {
                  key: item.id,
                  className: `dsh-import-provider-row${item.enabled ? ' is-focused' : ''}`,
                  'data-failed': itemHasError ? '' : undefined,
                },
                  h('label', { className: 'dsh-import-provider-check' }, h('input', {
                    type: 'checkbox', className: 'dsh-import-checkbox',
                    'aria-label': t(`Select provider ${item.displayName}`, `选择 Provider ${item.displayName}`),
                    checked: item.enabled,
                    disabled: saving,
                    onChange: (event) => toggleSources([item.id], event.target.checked),
                  })),
                  h('button', {
                    type: 'button', className: 'dsh-import-provider',
                    'aria-pressed': item.enabled, 'aria-label': item.displayName, title: item.projectsError || item.displayName, autoFocus: item.id === initialSourceId,
                    disabled: saving || loading === 'opening',
                    onClick: () => {

                      if (item.enabled && item.projectsError) { stopScan(item.id); startScan(item.id); }
                      else toggleSources([item.id], !item.enabled);
                    },
                  },
                    h(ProviderIcon, { item }),
                    h('span', { className: 'dsh-import-provider-name' }, item.displayName),
                    item.scanning ? spinner() : null,
                    itemChosen ? h('span', { className: 'dsh-import-count' }, itemChosen) : null,
                  ),
                );
              }),
              !sources.length && !loading && !error ? h('p', { className: 'dsh-import-placeholder' },
                t('Enable a provider with session import support.', '请启用支持会话导入的 Provider。')) : null,
            ),
          ),
          h('div', { className: 'dsh-import-browser' },
            h('section', { className: 'dsh-import-list dsh-import-project-list', 'aria-label': t('Source projects', '来源项目') },
              h('div', { className: 'dsh-import-list-heading' },
                h('label', null, h('input', {
                  ref: allProjectsCheckbox, type: 'checkbox', className: 'dsh-import-checkbox', 'aria-label': t('Select all projects', '全选项目'), checked: allChosenInActive, disabled: Boolean(loading) || !eligibleInActive,
                  onChange: (event) => chooseAcross({ checked: event.target.checked }),
                }), t('Projects', '项目')),
                h('span', { className: 'dsh-import-result' }, t(`Selected ${chosenInActive}/${eligibleInActive}`, `已选 ${chosenInActive}/${eligibleInActive}`)),
                h('button', { type: 'button', className: 'dsh-import-eye', 'aria-pressed': showInvalid,
                  'aria-label': t('Unavailable directories','不可用目录'),
                  title: showInvalid ? t('Hide unavailable directories', '隐藏不可用目录') : t('Show unavailable directories', '显示不可用目录'),
                  onClick: changeFilter }, h(Eye, { open: showInvalid }), t('Unavailable', '不可用目录')),
              ),
              h('div', { className:'dsh-import-items',ref:projectList.element,onScroll:projectList.onScroll },
                projectList.page.rows.map(renderProject))),
            h('section',{className:'dsh-import-list dsh-import-session-list dsh-import-compact-groups','aria-label':t('All sessions','全部会话')},
              h('div',{className:'dsh-import-list-heading'},h('label',null,
                h('input',{type:'checkbox',className:'dsh-import-checkbox',checked:!!summary.available && selectedCount===summary.available,
                  ref:n=>{if(n)n.indeterminate=selectedCount>0 && selectedCount<summary.available;},
                  disabled:saving || !summary.available,onChange:e=>chooseAcross({checked:e.target.checked})}),t('Sessions','会话')),
                h('span',{className:'dsh-import-result'},t('Selected ','已选 ')+selectedCount+'/'+(summary.available||0)),
                h('button',{type:'button',className:'dsh-import-eye','aria-pressed':showImported,
                  'aria-label':t('Imported sessions','已导入会话'),
                  title:showImported ? t('Hide imported sessions','隐藏已导入会话') : t('Show imported sessions','显示已导入会话'),
                  onClick:()=>{setShowImported(!showImported);sessionList.jump(null);}},
                  h(Eye,{open:showImported}),t('Imported','已导入'))),
              h('div',{className:'dsh-import-items',ref:sessionList.element,onScroll:sessionList.onScroll},
                !showImported && !loading && !sessionList.page.rows.length && !sessionList.failure &&
                  h('div',{className:'dsh-import-result',style:{padding:'12px',textAlign:'center'}},
                    t('No sessions to import. Imported sessions are hidden.', '暂无待导入会话，已导入会话已隐藏。')),
                sessionList.page.rows.map(renderFeed),
                sessionList.page.rows.length > 0 && !sessionList.page.after && h('div',{'aria-hidden':true,style:{flex:'none',height:'calc(100% - 26px)'}}))),
          ),
        ),
        h('footer', { className: 'dsh-import-footer' },
          h('div', { className: 'dsh-import-summary', 'aria-live': 'polite' },
            error || projectList.failure || sessionList.failure || progress || sources.find(item => item.enabled && item.projectsError)?.projectsError || (loading ? t('Loading…', '正在加载…') : null)
              || (counts.length || failures ? h(Fragment, null,
                counts.map((item) => h(Tag, { key: item, tone: 'neutral' }, item)),
                failures ? h('button', { type: 'button', className: 'dsh-import-fail-btn', onClick: showFailure },
                  t(`${failures} failed · Locate`, `${failures} 项失败 · 定位`)) : null)
                : chosenCount ? t(`${selectedCount} sessions → ${summary.destinations} projects`,
                    `已选择 ${selectedCount} 条会话，将归入 ${summary.destinations} 个项目`) : null)),
          h('div', { className: 'dsh-import-footer-actions' },
            ready && !chosenCount && !failures && !loading
              ? h(Button, { variant: 'primary', onClick: close }, t('Done', '完成'))
              : h(Fragment, null,
                h(Button, { variant: 'outline', disabled: saving, onClick: close },
                  ready ? t('Done', '完成') : t('Close', '关闭')),
                h(Button, { variant: 'primary', disabled: Boolean(loading) || pendingChoice > 0 || sources.some(item => item.bulk && item.scanning) || !chosenCount, onClick: confirm },
                  saving ? t('Importing…', '导入中…') : retry ? t(`Retry ${retryCount} failures`, `重试 ${retryCount} 项失败`)
                    : selectedCount ? t(`Import ${selectedCount} session${selectedCount === 1 ? '' : 's'}`, `导入 ${selectedCount} 条会话`) : t('Import', '导入'))),
          ),
        ),
      ));
    }

    function importLabel() {
      return document.documentElement.lang.toLowerCase().startsWith('zh')
        ? '导入外部会话' : 'Import external sessions';
    }

    // The workspace header has a DOM marker but does not expose an action slot.
    function HeaderAction({ addLabel, openImport }) {
      const [placement, setPlacement] = useState(null);
      useLayoutEffect(() => {
        const mount = document.createElement('span');
        mount.dataset.externalSessionImport = '';
        mount.style.display = 'contents';
        const style = document.createElement('style');
        style.textContent = `
          [data-sidebar-workspace-header]:not(:has(input[tabindex="0"])) div:has(> [data-external-session-import]) { max-width: none }
          [data-sidebar-workspace-header]:not(:has(input)):has([data-external-session-import]) { height: auto }
          [data-sidebar-workspace-header]:not(:has(input)) div:has(> [data-external-session-import]) { flex-direction: column }
        `;
        mount.append(style);
        let anchor;
        function sync() {
          if (anchor?.isConnected && anchor.previousSibling === mount) return;
          if (!anchor && mount.isConnected && !mount.nextSibling) return;
          const header = document.querySelector('[data-sidebar-workspace-header]');
          const add = [...(header?.querySelectorAll('button[aria-label]') ?? [])]
            .find(button => button.getAttribute('aria-label') === addLabel());
          anchor = add;
          // Profiles without a directory picker still have a header action group.
          const group = add?.parentElement ?? header?.querySelector(':scope > div[class*="headerActions"]');
          if (!group) {
            mount.remove();
            setPlacement(null);
            return;
          }
          group.insertBefore(mount, add ?? null);
          const className = add?.className ?? group.querySelector('button')?.className;
          setPlacement(previous => previous && previous.className === className ? previous : { mount, className });
        }
        sync();
        const observer = new MutationObserver(sync);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
        return () => { observer.disconnect(); mount.remove(); };
      }, [addLabel]);
      return placement && createPortal(h('button', {
        type: 'button', className: placement.className,
        style: placement.className ? undefined : { width: 36, height: 36, border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer' },
        title: importLabel(), 'aria-label': importLabel(), onClick: openImport,
      }, h(IconDownloadOutlineRegular, { size: 16, 'aria-hidden': true })), placement.mount);
    }

    function ImportOverlay({ useImportState, openSession, openWorkspace, closeImport }) {
      const state = useImportState((value) => value);
      return state?.open ? h(Fragment, null,
        h('style', null, css),
        h(ImportDialog, {
          key: state.requestId || 0,
          initialSourceId: state.sourceId || null,
          workspace: state.workspace,
          openSession,
          openWorkspace,
          close: closeImport,
        }),
      ) : null;
    }

    return {
      name: 'external-agent-session-import-client',
      inject: ['slots', 'uiWorkspace', 'contextMenus', 'locale'],
      apply(ctx) {
        let requestSeq = 0;
        const importState = createSnapshotStore({ open: false, sourceId: null, requestId: 0 });
        const openImport = (sourceId = null, workspace = null) => {
          requestSeq += 1;
          importState.set({
            open: true, workspace,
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
        const menuId = 'external-agent-session-import';
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon', key: menuId,
        }, IconDownloadOutlineRegular));
        ctx.effect(() => ctx.contextMenus.register({
          id: menuId, target: 'workspace', order: 225,
          resolve: ({ workspaceId, displayTitle }) => [{
            id: menuId, label: importLabel(), icon: { key: menuId },
            run: () => openImport(null, { workspaceId, displayTitle }),
          }],
        }), 'external-agent-session-import: workspace menu');
        const headerProps = { addLabel: () => ctx.locale.bind('workspace')('workspace.add'), openImport: () => openImport() };
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'external-session-import-header', inject: () => headerProps,
        }, HeaderAction));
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
