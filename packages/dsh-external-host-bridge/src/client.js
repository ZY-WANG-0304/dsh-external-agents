/**
 * Browser half of `dsh-external-host-bridge`.
 *
 * Mounts a quiet, token-native "External Engine x Preset bridge status" hint in:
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
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (primitives && typeof primitives.Tooltip === 'function') Tooltip = primitives.Tooltip;
    } catch {}

    const STYLE_TAG_ID = 'dsh-external-host-bridge/PresetBridgeHint.css';
    const LOCALE_NS = 'dsh-external-host-bridge';
    const DRIVERS_API_PATH = '/api/dsh-external-agents/drivers';
    const EMPTY_DIRECTORY_SNAPSHOT = Object.freeze({ current: null, groups: [], status: 'idle' });
    const EMPTY_SESSIONS_SNAPSHOT = Object.freeze({ byId: {} });
    const EMPTY_DRIVERS_SNAPSHOT = Object.freeze({ drivers: [], loaded: true });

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
      },
    };

    const CSS_TEXT = [
      '.dsh-host-bridge-hint{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:380px;padding:1px 6px;border-radius:var(--dsw-radius-sm,6px);color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));font-family:inherit;font-size:var(--dsh-content-font-size-secondary,12px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;user-select:none;cursor:default;transition:color 120ms ease}',
      '.dsh-host-bridge-hint[data-surface="hero"]{font-size:12px;line-height:18px;padding:2px 6px}',
      '@media (hover:hover){.dsh-host-bridge-hint:hover{color:var(--dsw-alias-label-secondary,inherit)}}',
      '.dsh-host-bridge-hint-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:13px;height:13px;opacity:.85}',
      '.dsh-host-bridge-hint-icon svg{width:13px;height:13px;display:block}',
      '.dsh-host-bridge-hint-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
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

    function resolveDriversApiUrl() {
      const relPath = DRIVERS_API_PATH.replace(/^\/+/, '');
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(relPath, document.baseURI).href;
        } catch {}
      }
      return DRIVERS_API_PATH;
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
          .fetch(resolveDriversApiUrl(), { method: 'GET', credentials: 'same-origin' })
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

    function presetStatusKey(presetId, supportsMcpServers = true) {
      if (presetId === 'minimal') return 'minimal';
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
      defaultPresetStore,
      loadDirectory,
      loadDefaultPreset,
      t,
    }) {
      ensureStyles();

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

      const summary = sessionId ? sessionsState?.byId?.[sessionId] : undefined;
      const sessionPreset = summary?.projectionValues?.agentPreset;
      const presetId =
        typeof sessionPreset === 'string' && sessionPreset.length > 0
          ? sessionPreset
          : defaultPresetId || 'standard';

      const supportsMcpServers = activeDriver.capabilities?.mcpServers !== false;
      const key = presetStatusKey(presetId, supportsMcpServers);
      const params = { engine: engineLabel, preset: presetId };
      const label = translate(`status.${key}.label`, params);
      const detail = translate(`status.${key}.detail`, params);

      const badge = h(
        'span',
        {
          className: 'dsh-host-bridge-hint',
          'data-dsh-host-bridge-hint': 'true',
          'data-surface': surface,
          'data-preset': presetId,
          'data-provider': currentProvider,
          'data-bridge-mode': key,
          title: Tooltip ? undefined : detail,
        },
        h(
          'span',
          { className: 'dsh-host-bridge-hint-icon', 'aria-hidden': 'true' },
          h(BridgeIcon, { muted: key === 'minimal' || key === 'context_only' }),
        ),
        h('span', { className: 'dsh-host-bridge-hint-text' }, label),
      );

      if (Tooltip) {
        return h(
          Tooltip,
          { label: detail, side: surface === 'hero' ? 'bottom' : 'top', portal: true },
          badge,
        );
      }
      return badge;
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
              order: 20,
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
