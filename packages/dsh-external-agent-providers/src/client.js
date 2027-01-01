/**
 * Browser half of `dsh-external-agent-providers`.
 *
 * Registers an icon-only runtime engine trigger + quick-switch menu in
 * `conversation.input.right` (composer bottom bar, directly to the left of the
 * model picker), styled natively to match DSH's 28px toolbar controls and using
 * each product's official brand mark (DeepSeek whale, OpenAI blossom for Codex,
 * Claude sunburst, Antigravity mark).
 */
window.__ModuleLoader__.load({
  id: 'dsh-external-agent-providers',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    let Tooltip = null;
    let Menu = null;
    let ChevronDownIcon = null;
    let FishLogo = null;
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives');
      if (primitives && typeof primitives.Tooltip === 'function') Tooltip = primitives.Tooltip;
      if (primitives && typeof primitives.Menu === 'function') Menu = primitives.Menu;
      if (primitives && typeof primitives.IconChevronDownOutlineRegular === 'function') {
        ChevronDownIcon = primitives.IconChevronDownOutlineRegular;
      }
      if (primitives && typeof primitives.FishLogo === 'function') FishLogo = primitives.FishLogo;
    } catch {}

    const STYLE_TAG_ID = 'dsh-external-agent-providers/EngineIndicator.css';
    const EMPTY_DIRECTORY_SNAPSHOT = Object.freeze({ current: null, groups: [], status: 'idle' });
    const VALID_REPLY_BADGE_PLACEMENTS = new Set([
      'turn-tail',
      'turn-tail-top',
      'assistant-actions',
      'assistant-actions-start',
      'hidden',
    ]);
    const DEFAULT_DISPLAY_SETTINGS = Object.freeze({
      replyBadgePlacement: 'turn-tail-top',
      useEngineRunningIcon: true,
      showNativeReplyBadge: true,
    });
    const MIN_HANDOFF_TOKENS = 1024;
    const MAX_HANDOFF_TOKENS = 64000;
    const DEFAULT_HANDOFF_SETTINGS = Object.freeze({
      maxTokens: 16000,
    });
    const EMPTY_DRIVERS_SNAPSHOT = Object.freeze({
      drivers: [],
      loaded: true,
      display: DEFAULT_DISPLAY_SETTINGS,
      handoff: DEFAULT_HANDOFF_SETTINGS,
    });
    const LOCALE_NS = 'dsh-external-agent-providers';
    const DRIVERS_API_PATH = '/api/dsh-external-agents/drivers';
    const DRIVERS_REFRESH_MODELS_API_PATH = '/api/dsh-external-agents/refresh-models';
    const DRIVERS_CONFIG_API_PATH = '/api/dsh-external-agents/config';
    const BRIDGE_CATALOG_API_PATH = '/api/dsh-external-agents/host-bridge/catalog';
    const EMPTY_STRING_LIST = Object.freeze([]);
    const DEFAULT_DISABLED_TOOLS = Object.freeze([
      'create_worktree',
      'ralph',
      'ralph-loop',
      'team_task_*',
      'team_task_create',
      'team_task_get',
      'team_task_list',
      'team_task_update',
      'web_fetch',
      'web_search',
      'workflow',
    ]);
    const DEFAULT_BRIDGE_DRAFTS = Object.freeze({
      hostContext: true,
      historyRecall: true,
      mcp: true,
      skills: true,
      tools: true,
      disabledSkills: EMPTY_STRING_LIST,
      disabledMcpServers: EMPTY_STRING_LIST,
      disabledTools: DEFAULT_DISABLED_TOOLS,
    });

    const normalizeStringList = (raw) => {
      if (!Array.isArray(raw) || raw.length === 0) return [];
      const seen = new Set();
      const out = [];
      for (const item of raw) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
      out.sort();
      return out;
    };

    const stringListEquals = (a, b) => {
      const left = Array.isArray(a) ? a : EMPTY_STRING_LIST;
      const right = Array.isArray(b) ? b : EMPTY_STRING_LIST;
      if (left.length !== right.length) return false;
      for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) return false;
      }
      return true;
    };

    const normalizeBridgeDrafts = (raw) => ({
      hostContext: typeof raw?.hostContext === 'boolean' ? raw.hostContext : DEFAULT_BRIDGE_DRAFTS.hostContext,
      historyRecall: typeof raw?.historyRecall === 'boolean' ? raw.historyRecall : DEFAULT_BRIDGE_DRAFTS.historyRecall,
      mcp: typeof raw?.mcp === 'boolean' ? raw.mcp : DEFAULT_BRIDGE_DRAFTS.mcp,
      skills: typeof raw?.skills === 'boolean' ? raw.skills : DEFAULT_BRIDGE_DRAFTS.skills,
      tools: typeof raw?.tools === 'boolean' ? raw.tools : DEFAULT_BRIDGE_DRAFTS.tools,
      disabledSkills: normalizeStringList(raw?.disabledSkills),
      disabledMcpServers: normalizeStringList(raw?.disabledMcpServers),
      disabledTools: Array.isArray(raw?.disabledTools)
        ? normalizeStringList(raw.disabledTools)
        : [...DEFAULT_BRIDGE_DRAFTS.disabledTools],
    });

    const bridgeDraftsKey = (raw) => {
      const n = normalizeBridgeDrafts(raw);
      return JSON.stringify(n);
    };

    const bridgeDraftsEqual = (a, b) => {
      const left = normalizeBridgeDrafts(a);
      const right = normalizeBridgeDrafts(b);
      return (
        left.hostContext === right.hostContext &&
        left.historyRecall === right.historyRecall &&
        left.mcp === right.mcp &&
        left.skills === right.skills &&
        left.tools === right.tools &&
        stringListEquals(left.disabledSkills, right.disabledSkills) &&
        stringListEquals(left.disabledMcpServers, right.disabledMcpServers) &&
        stringListEquals(left.disabledTools, right.disabledTools)
      );
    };

    const resolvePresetBaseBridgeDrafts = (bridgeDefaults, presetId, globalClassDefaults, explicitClassOverrides) => {
      const explicit = explicitClassOverrides || bridgeDefaults?.explicitClassOverrides;
      const presetExplicit = presetId ? explicit?.byPreset?.[presetId] : undefined;
      const baseWithGlobal = {
        ...(bridgeDefaults || {}),
        mcp:
          typeof presetExplicit?.mcp === 'boolean'
            ? presetExplicit.mcp
            : typeof explicit?.mcp === 'boolean'
              ? explicit.mcp
              : typeof globalClassDefaults?.mcp === 'boolean'
                ? globalClassDefaults.mcp
                : typeof bridgeDefaults?.mcp === 'boolean'
                  ? bridgeDefaults.mcp
                  : DEFAULT_BRIDGE_DRAFTS.mcp,
        skills:
          typeof presetExplicit?.skills === 'boolean'
            ? presetExplicit.skills
            : typeof explicit?.skills === 'boolean'
              ? explicit.skills
              : typeof globalClassDefaults?.skills === 'boolean'
                ? globalClassDefaults.skills
                : typeof bridgeDefaults?.skills === 'boolean'
                  ? bridgeDefaults.skills
                  : DEFAULT_BRIDGE_DRAFTS.skills,
      };
      const fallback = normalizeBridgeDrafts(baseWithGlobal);
      const byPreset = bridgeDefaults?.byPreset;
      if (presetId && byPreset && typeof byPreset === 'object' && byPreset[presetId]) {
        return normalizeBridgeDrafts({
          ...fallback,
          ...byPreset[presetId],
          mcp:
            typeof presetExplicit?.mcp === 'boolean'
              ? presetExplicit.mcp
              : typeof explicit?.mcp === 'boolean'
                ? explicit.mcp
                : typeof globalClassDefaults?.mcp === 'boolean'
                  ? globalClassDefaults.mcp
                  : typeof byPreset[presetId].mcp === 'boolean'
                    ? byPreset[presetId].mcp
                    : fallback.mcp,
          skills:
            typeof presetExplicit?.skills === 'boolean'
              ? presetExplicit.skills
              : typeof explicit?.skills === 'boolean'
                ? explicit.skills
                : typeof globalClassDefaults?.skills === 'boolean'
                  ? globalClassDefaults.skills
                  : typeof byPreset[presetId].skills === 'boolean'
                    ? byPreset[presetId].skills
                    : fallback.skills,
        });
      }
      return fallback;
    };

    const BRIDGE_BOOL_KEYS = ['hostContext', 'historyRecall', 'mcp', 'skills', 'tools'];
    const BRIDGE_LIST_KEYS = ['disabledSkills', 'disabledMcpServers', 'disabledTools'];
    const ALL_BRIDGE_KEYS = [...BRIDGE_BOOL_KEYS, ...BRIDGE_LIST_KEYS];

    const diffBridgeDrafts = (draft, base) => {
      const left = normalizeBridgeDrafts(draft);
      const right = normalizeBridgeDrafts(base);
      const diff = {};
      for (const key of BRIDGE_BOOL_KEYS) {
        if (left[key] !== right[key]) diff[key] = left[key];
      }
      for (const key of BRIDGE_LIST_KEYS) {
        if (!stringListEquals(left[key], right[key])) diff[key] = left[key];
      }
      return diff;
    };

    const normalizePresetBridgeDraftsMap = (bridgeDefaults, globalClassDefaults, explicitClassOverrides) => {
      const byPreset = bridgeDefaults?.byPreset;
      const out = {};
      if (byPreset && typeof byPreset === 'object' && !Array.isArray(byPreset)) {
        for (const [presetId, entry] of Object.entries(byPreset)) {
          if (!presetId) continue;
          out[presetId] = resolvePresetBaseBridgeDrafts(
            bridgeDefaults,
            presetId,
            globalClassDefaults,
            explicitClassOverrides,
          );
        }
      }
      return out;
    };

    const bridgeDefaultsSignature = (bridgeDefaults) => {
      const base = normalizeBridgeDrafts(bridgeDefaults);
      const byPreset = normalizePresetBridgeDraftsMap(bridgeDefaults);
      const sortedPresetKeys = Object.keys(byPreset).sort();
      const orderedByPreset = {};
      for (const key of sortedPresetKeys) orderedByPreset[key] = byPreset[key];
      return JSON.stringify({ base, byPreset: orderedByPreset });
    };
    const SETTINGS_SECTION_ID = 'external-agents';
    const BUILD_DRIVER_DOC_URL =
      'https://github.com/ZY-WANG-0304/dsh-external-agents/blob/main/docs/build-a-driver.md';
    const OPEN_SESSION_IMPORT_EVENT = 'dsh-external-agents:open-session-import';

    function normalizeDisplaySettings(raw) {
      return {
        replyBadgePlacement:
          typeof raw?.replyBadgePlacement === 'string' && VALID_REPLY_BADGE_PLACEMENTS.has(raw.replyBadgePlacement)
            ? raw.replyBadgePlacement
            : DEFAULT_DISPLAY_SETTINGS.replyBadgePlacement,
        useEngineRunningIcon: raw?.useEngineRunningIcon !== false,
        showNativeReplyBadge:
          typeof raw?.showNativeReplyBadge === 'boolean'
            ? raw.showNativeReplyBadge
            : DEFAULT_DISPLAY_SETTINGS.showNativeReplyBadge,
      };
    }

    function normalizeHandoffSettings(raw) {
      const parsed = Number(raw?.maxTokens);
      return {
        maxTokens: Number.isFinite(parsed)
          ? Math.max(MIN_HANDOFF_TOKENS, Math.min(MAX_HANDOFF_TOKENS, Math.round(parsed)))
          : DEFAULT_HANDOFF_SETTINGS.maxTokens,
      };
    }

    const DICTIONARIES = {
      zh: {
        'engine.native': 'Harness',
        'turn.agentModel': '本轮对话由 {agent} 使用 {model} 完成。',
        'turn.unknownAgent': '本轮对话使用 {model} 完成；智能体信息未记录（提供方：{provider}）。',
        'tooltip.current': '当前执行引擎：{engine}（点击切换）',
        'tooltip.currentSingle': '当前执行引擎：{engine}',
        'menu.title': '执行引擎',
        'aria.trigger': '执行引擎，当前 {engine}',
        'compaction.running': '正在压缩上下文…',
        'compaction.completed': '上下文已压缩',
        'compaction.no_change': '无需压缩上下文',
        'compaction.unconfirmed': '压缩结果未确认',
        'compaction.failed': '上下文压缩失败',
        'compaction.cancelled': '已取消压缩',
        'compaction.cancelWarning': '已取消压缩请求，压缩可能已生效。请先检查会话再重试。',
        'compaction.beforeTokens': '压缩前',
        'compaction.afterTokens': '压缩后',
        'models.syncing': '同步模型中…',
        'settings.nav': '外部智能体',
        'settings.title': '外部智能体',
        'settings.reorder': '调整 {name} 的顺序，上下方向键也可移动',
        'settings.intro': '拖动卡片可调整 Agent 选择框和模型分组的顺序。',
        'settings.connectMore': '如何接入更多外部智能体',
        'settings.refreshAll': '刷新全部模型',
        'settings.retryCatalog': '能力目录加载失败，点击重试',
        'settings.refreshing': '刷新中…',
        'settings.empty': '当前没有已注册的外部智能体 Provider。',
        'settings.loading': '正在读取已接入的 Provider…',
        'settings.status.ready': '已就绪',
        'settings.status.unavailable': '未检测到 CLI',
        'settings.status.disabled': '已停用',
        'settings.status.refreshing': '同步模型中',
        'settings.modelsCount': '{count} 个模型',
        'settings.providerId': '路由 ID',
        'settings.detectedPath': '当前路径',
        'settings.detectedPathNone': '未检测到可执行文件',
        'settings.capabilities': '能力',
        'settings.cap.resume': '会话恢复',
        'settings.cap.steer': '插话转向',
        'settings.cap.mcp': 'MCP 桥接',
        'settings.cap.reasoning': '推理强度',
        'settings.cap.vision': '图片输入',
        'settings.toggle.aria': '启用 {name}',
        'settings.configure': '配置',
        'settings.collapse': '收起',
        'settings.refresh': '刷新模型',
        'settings.importSessions': '会话导入',
        'settings.binaryPath.label': 'CLI 可执行文件路径',
        'settings.binaryPath.placeholder': '留空则自动从 PATH 探测',
        'settings.binaryPath.hint': '留空时自动在 PATH、~/.local/bin、Homebrew 中探测；填写绝对路径可固定指定版本。',
        'settings.exposeUnavailable.label': '未检测到 CLI 时仍显示路由',
        'settings.exposeUnavailable.hint': '开启后，即使本机未检测到可执行文件，也会在模型列表中保留占位项。',
        'settings.bridge.title': '桥接默认值',
        'settings.bridge.hint': '按 Agent 模式配置该 Provider 的默认桥接策略；会话中仍可微调。',
        'settings.bridge.presetLabel': 'Agent 模式',
        'settings.bridge.presetDefault': '默认',
        'settings.bridge.reset': '重置为预设',
        'settings.bridge.resetTitle': '将当前模式的桥接配置重置为插件预设默认值',
        'settings.bridge.minimalUnsupported': '极简模式不支持宿主能力桥接；该模式下不会向外部智能体传递宿主上下文、技能、MCP 或 DSH 工具。',
        'settings.bridge.scopeNote': '仅展示当前模式的全局静态可见能力；项目目录（cwd）级技能与会话动态工具在会话侧边栏实时展示。',
        'settings.bridge.searchPlaceholder': '搜索技能、MCP、工具或上下文',
        'settings.bridge.searchEmpty': '没有匹配的技能、MCP 或工具。',
        'settings.bridge.loading': '正在读取 DSH 能力清单…',
        'settings.bridge.hostContext': '宿主上下文',
        'settings.bridge.hostContextHint': '为外部智能体提供 DSH 宿主环境与会话历史上下文。',
        'settings.bridge.hostInfo': '宿主信息注入',
        'settings.bridge.hostInfoHint': '主动注入当前工作区、配置与预设说明。',
        'settings.bridge.historyRecall': '会话历史召回',
        'settings.bridge.historyRecallHint': '允许外部智能体按需查阅当前会话历史。',
        'settings.bridge.showOptions': '查看选项',
        'settings.bridge.hideOptions': '收起选项',
        'settings.bridge.mcp': 'MCP',
        'settings.bridge.mcpHint': 'DSH 配置的 MCP server 交给 provider 自己的 MCP client 连接；按 server 开关。',
        'settings.bridge.mcpCount': '{enabled}/{total} server',
        'settings.bridge.mcpShowServers': '查看服务',
        'settings.bridge.mcpHideServers': '收起服务',
        'settings.bridge.mcpShowInterfaces': '查看接口',
        'settings.bridge.mcpHideInterfaces': '收起接口',
        'settings.bridge.mcpInterfacesEmpty': '当前 DSH 视野里没有可展示的接口。',
        'settings.bridge.mcpToolCount': '{count} 工具',
        'settings.bridge.mcpEmpty': '当前 profile 没有配置 MCP server。',
        'settings.bridge.skills': '技能',
        'settings.bridge.skillsHint': 'DSH 技能交给 provider 原生加载；可按分组或单条 skill 开关。',
        'settings.bridge.skillToolHint': '通过宿主的 skill 工具按需加载技能。',
        'settings.bridge.mcpReason.policy-excluded': '工具策略已排除',
        'settings.bridge.skillsShowGroups': '查看分组',
        'settings.bridge.skillsHideGroups': '收起分组',
        'settings.bridge.skillsShowItems': '查看技能',
        'settings.bridge.skillsHideItems': '收起技能',
        'settings.bridge.skillsCount': '{enabled}/{total} 技能',
        'settings.bridge.skillsEmpty': '当前 profile 没有可传递的 DSH 技能。',
        'settings.bridge.tools': '工具',
        'settings.bridge.toolsHint': 'DSH 宿主工具；分为官方工具与用户插件工具，可按组或逐项开关。',
        'settings.bridge.toolsShowGroups': '查看分组',
        'settings.bridge.toolsHideGroups': '收起分组',
        'settings.bridge.toolsShowItems': '查看工具',
        'settings.bridge.toolsHideItems': '收起工具',
        'settings.bridge.officialTools': '官方工具',
        'settings.bridge.officialToolsHint': 'DSH 官方预装工具；组内按 DSH 注册顺序。',
        'settings.bridge.userTools': '用户插件工具',
        'settings.bridge.userToolsHint': '用户安装插件注册的工具；组内按 DSH 注册顺序。',
        'settings.bridge.toolsEmpty': '当前没有可桥接的 DSH 宿主工具。',
        'settings.bridge.unsupportedMcp': '当前 provider 不支持 MCP 桥接。',
        'settings.bridge.unsupportedSkills': '当前 provider 不支持原生技能。',
        'settings.bridge.mcpReason.server-disabled': 'DSH 中已禁用',
        'settings.bridge.mcpReason.credential-managed': '凭据由 DSH 管理',
        'settings.bridge.mcpReason.unsupported': '传输方式不支持',
        'settings.bridge.subagents': '子智能体',
        'settings.bridge.subagentsHint': '使用 DSH 模型路由与审批的子智能体工具。',
        'settings.bridge.web': '联网工具',
        'settings.bridge.webHint': 'DSH 的 web_search / web_fetch；外部 CLI 通常自带联网。',
        'settings.save': '保存',
        'settings.saving': '保存中…',
        'settings.reset': '恢复默认',
        'settings.saved': '已保存并即时生效',
        'settings.saveFailed': '保存失败：{reason}',
        'settings.modelsPreview': '已发现模型',
        'settings.runningIcon': '运行时替换为引擎图标',
        'settings.replyBadge.title': '回复智能体标识',
        'settings.replyBadge.placement.label': '显示位置',
        'settings.replyBadge.placement.turnTail': '回复底部（操作栏上方）',
        'settings.replyBadge.placement.turnTailTop': '回复尾部顶部（紧贴正文）',
        'settings.replyBadge.placement.assistantActionsStart': '操作栏最前',
        'settings.replyBadge.placement.assistantActions': '操作栏末尾',
        'settings.replyBadge.placement.hidden': '不显示',
        'settings.replyBadge.showNative.label': '含原生 Harness',
        'settings.replyBadge.preview.external': '外部智能体回复',
        'settings.replyBadge.preview.native': '原生 Harness 回复',
        'settings.handoff.title': '上下文交接预算',
        'settings.handoff.maxTokens.label': '最大 Token 上限',
        'settings.handoff.maxTokens.hint': '跨引擎切换或无法原生分叉时，转交历史上下文的 Token 上限（1,024–64,000，默认 16,000）。',
        'settings.handoff.invalid': '请输入 1024 到 64000 之间的整数',
      },
      en: {
        'engine.native': 'Harness',
        'turn.agentModel': 'This turn was completed by {agent} using {model}.',
        'turn.unknownAgent': 'This turn used {model}; Agent identity was not recorded (provider: {provider}).',
        'tooltip.current': 'Active runtime engine: {engine} (click to switch)',
        'tooltip.currentSingle': 'Active runtime engine: {engine}',
        'menu.title': 'Runtime Engine',
        'aria.trigger': 'Runtime engine, current {engine}',
        'compaction.running': 'Compacting context…',
        'compaction.completed': 'Context compacted',
        'compaction.no_change': 'No compaction needed',
        'compaction.unconfirmed': 'Compaction unconfirmed',
        'compaction.failed': 'Compaction failed',
        'compaction.cancelled': 'Compaction cancelled',
        'compaction.cancelWarning': 'Compaction cancelled. Changes may already have taken effect. Check the session before retrying.',
        'compaction.beforeTokens': 'Before',
        'compaction.afterTokens': 'After',
        'models.syncing': 'Syncing models…',
        'settings.nav': 'External Agents',
        'settings.title': 'External Agents',
        'settings.reorder': 'Reorder {name}. Use the up and down arrow keys to move.',
        'settings.intro': 'Drag cards to reorder agents in the selector and model list.',
        'settings.connectMore': 'How to add more external agents',
        'settings.refreshAll': 'Refresh all models',
        'settings.retryCatalog': 'Failed to load capabilities. Retry',
        'settings.refreshing': 'Refreshing…',
        'settings.empty': 'No external coding agent providers are currently registered.',
        'settings.loading': 'Loading connected providers…',
        'settings.status.ready': 'Ready',
        'settings.status.unavailable': 'CLI not found',
        'settings.status.disabled': 'Disabled',
        'settings.status.refreshing': 'Syncing models',
        'settings.modelsCount': '{count} models',
        'settings.providerId': 'Route ID',
        'settings.detectedPath': 'Resolved path',
        'settings.detectedPathNone': 'No executable detected',
        'settings.capabilities': 'Capabilities',
        'settings.cap.resume': 'Resume',
        'settings.cap.steer': 'Steer',
        'settings.cap.mcp': 'MCP',
        'settings.cap.reasoning': 'Reasoning',
        'settings.cap.vision': 'Vision',
        'settings.toggle.aria': 'Enable {name}',
        'settings.configure': 'Configure',
        'settings.collapse': 'Collapse',
        'settings.refresh': 'Refresh models',
        'settings.importSessions': 'Import sessions',
        'settings.binaryPath.label': 'CLI executable path',
        'settings.binaryPath.placeholder': 'Leave blank to auto-detect from PATH',
        'settings.binaryPath.hint': 'Auto-detects from PATH, ~/.local/bin, and Homebrew when empty. Set an absolute path to pin a specific binary.',
        'settings.exposeUnavailable.label': 'Show route when CLI is unavailable',
        'settings.exposeUnavailable.hint': 'Keep a placeholder entry in the model picker even when the binary is not detected locally.',
        'settings.bridge.title': 'Bridge defaults',
        'settings.bridge.hint': 'Per-preset bridge defaults for this provider; each session can still override them.',
        'settings.bridge.presetLabel': 'Agent mode',
        'settings.bridge.presetDefault': 'Default',
        'settings.bridge.reset': 'Reset defaults',
        'settings.bridge.resetTitle': 'Reset this mode’s bridge settings to plugin built-in defaults',
        'settings.bridge.minimalUnsupported': 'Minimal mode does not support Harness host bridging; no host context, skills, MCP servers, or DSH tools are passed.',
        'settings.bridge.scopeNote': 'Shows static capabilities visible to this preset; project (cwd) skills and dynamic session tools are adjusted live in the session sidebar.',
        'settings.bridge.searchPlaceholder': 'Search skills, MCP, tools, or context',
        'settings.bridge.searchEmpty': 'No matching skills, MCP servers, or tools.',
        'settings.bridge.loading': 'Loading DSH capability catalog…',
        'settings.bridge.hostContext': 'Host context',
        'settings.bridge.hostContextHint': 'Provide DSH host environment and session history context.',
        'settings.bridge.hostInfo': 'Host info injection',
        'settings.bridge.hostInfoHint': 'Inject workspace, config, and preset guidance.',
        'settings.bridge.historyRecall': 'Session history recall',
        'settings.bridge.historyRecallHint': 'Allow querying earlier turns in this session on demand.',
        'settings.bridge.showOptions': 'Show options',
        'settings.bridge.hideOptions': 'Hide options',
        'settings.bridge.mcp': 'MCP',
        'settings.bridge.mcpHint': 'DSH MCP server configs are connected by the provider\'s own MCP client; server-level switches.',
        'settings.bridge.mcpCount': '{enabled}/{total} servers',
        'settings.bridge.mcpShowServers': 'Show servers',
        'settings.bridge.mcpHideServers': 'Hide servers',
        'settings.bridge.mcpShowInterfaces': 'Show interfaces',
        'settings.bridge.mcpHideInterfaces': 'Hide interfaces',
        'settings.bridge.mcpInterfacesEmpty': 'No visible interfaces in DSH.',
        'settings.bridge.mcpToolCount': '{count} tools',
        'settings.bridge.mcpEmpty': 'No MCP servers configured in this profile.',
        'settings.bridge.skills': 'Skills',
        'settings.bridge.skillsHint': 'DSH skills are loaded natively by the provider; toggle by group or individual skill.',
        'settings.bridge.skillToolHint': 'Load skills on demand through the host skill tool.',
        'settings.bridge.mcpReason.policy-excluded': 'Excluded by tool policy',
        'settings.bridge.skillsShowGroups': 'Show groups',
        'settings.bridge.skillsHideGroups': 'Hide groups',
        'settings.bridge.skillsShowItems': 'Show skills',
        'settings.bridge.skillsHideItems': 'Hide skills',
        'settings.bridge.skillsCount': '{enabled}/{total} skills',
        'settings.bridge.skillsEmpty': 'No DSH skills available in this profile.',
        'settings.bridge.tools': 'Tools',
        'settings.bridge.toolsHint': 'DSH host tools grouped into official and user-plugin tools; toggle by group or tool.',
        'settings.bridge.toolsShowGroups': 'Show groups',
        'settings.bridge.toolsHideGroups': 'Hide groups',
        'settings.bridge.toolsShowItems': 'Show tools',
        'settings.bridge.toolsHideItems': 'Hide tools',
        'settings.bridge.officialTools': 'Official tools',
        'settings.bridge.officialToolsHint': 'Tools from DSH official preinstalled packages; DSH registration order.',
        'settings.bridge.userTools': 'User plugin tools',
        'settings.bridge.userToolsHint': 'Tools registered by user-installed plugins; DSH registration order.',
        'settings.bridge.toolsEmpty': 'No bridgeable DSH host tools available.',
        'settings.bridge.unsupportedMcp': 'This provider does not support MCP bridging.',
        'settings.bridge.unsupportedSkills': 'This provider does not support native skills.',
        'settings.bridge.mcpReason.server-disabled': 'Disabled in DSH',
        'settings.bridge.mcpReason.credential-managed': 'DSH credential-managed',
        'settings.bridge.mcpReason.unsupported': 'Unsupported transport',
        'settings.bridge.subagents': 'Subagents',
        'settings.bridge.subagentsHint': 'Subagent tools that use DSH model routes and approvals.',
        'settings.bridge.web': 'Web tools',
        'settings.bridge.webHint': 'DSH web_search / web_fetch; external CLIs usually bring their own web access.',
        'settings.save': 'Save',
        'settings.saving': 'Saving…',
        'settings.reset': 'Reset',
        'settings.saved': 'Saved and applied live',
        'settings.saveFailed': 'Save failed: {reason}',
        'settings.modelsPreview': 'Discovered models',
        'settings.runningIcon': 'Replace the running indicator with the engine icon',
        'settings.replyBadge.title': 'Reply Agent Badge',
        'settings.replyBadge.placement.label': 'Badge placement',
        'settings.replyBadge.placement.turnTail': 'Turn tail bottom (above actions)',
        'settings.replyBadge.placement.turnTailTop': 'Turn tail top (below reply)',
        'settings.replyBadge.placement.assistantActionsStart': 'Action bar start',
        'settings.replyBadge.placement.assistantActions': 'Action bar end',
        'settings.replyBadge.placement.hidden': 'Hidden',
        'settings.replyBadge.showNative.label': 'Include Harness',
        'settings.replyBadge.preview.external': 'External agent reply',
        'settings.replyBadge.preview.native': 'Native Harness reply',
        'settings.handoff.title': 'Context Handoff Budget',
        'settings.handoff.maxTokens.label': 'Max token cap',
        'settings.handoff.maxTokens.hint': 'Token budget for portable history handoff across engines or non-native forks (1,024–64,000, default 16,000).',
        'settings.handoff.invalid': 'Enter an integer between 1024 and 64000',
      },
    };

    // Official product marks (DeepSeek whale from dsh-web-frontend favicon,
    // OpenAI Blossom monochrome mark, Claude sunburst, Antigravity A-mark).
    const DEEPSEEK_PATH =
      'M48.8354 10.0479C48.3232 9.79199 48.1025 10.2798 47.8032 10.5278C47.7007 10.6079 47.6143 10.7119 47.5273 10.8076C46.7793 11.624 45.9048 12.1597 44.7622 12.0957C43.0923 12 41.666 12.5356 40.4058 13.8398C40.1377 12.2319 39.2476 11.272 37.8926 10.6558C37.1836 10.3359 36.4668 10.0156 35.9702 9.31982C35.6235 8.82373 35.5293 8.27197 35.356 7.72754C35.2456 7.3999 35.1353 7.06396 34.7651 7.00781C34.3633 6.94385 34.2056 7.2876 34.0479 7.57568C33.418 8.75195 33.1733 10.0479 33.1973 11.3599C33.2524 14.312 34.4736 16.6641 36.8999 18.3359C37.1758 18.5278 37.2466 18.7197 37.1597 19C36.9946 19.5757 36.7974 20.1357 36.624 20.7119C36.5137 21.0801 36.3486 21.1597 35.9624 21C34.6309 20.4321 33.481 19.5918 32.4644 18.5757C30.7393 16.8721 29.1792 14.9917 27.2334 13.52C26.7764 13.1758 26.3193 12.856 25.8467 12.5518C23.8618 10.584 26.1069 8.96777 26.627 8.77588C27.1704 8.57568 26.8159 7.8877 25.0591 7.896C23.3022 7.90381 21.6953 8.50391 19.647 9.30371C19.3477 9.42383 19.0322 9.51172 18.7095 9.58398C16.8501 9.22363 14.9199 9.14355 12.9033 9.37598C9.10596 9.80762 6.07275 11.6396 3.84326 14.7681C1.16455 18.5278 0.53418 22.7998 1.30664 27.2559C2.11768 31.9521 4.46582 35.8398 8.07373 38.8799C11.8159 42.0322 16.1255 43.5762 21.041 43.2803C24.0269 43.104 27.3516 42.6963 31.1016 39.4561C32.0469 39.936 33.0396 40.1279 34.686 40.272C35.9546 40.3921 37.1758 40.208 38.1211 40.0078C39.6021 39.688 39.4995 38.2881 38.9639 38.0322C34.623 35.9678 35.5762 36.8081 34.71 36.1279C36.9155 33.4639 40.2402 30.6958 41.54 21.728C41.6426 21.0161 41.5557 20.5679 41.54 19.9917C41.5322 19.6396 41.6108 19.5039 42.0049 19.4639C43.0923 19.3359 44.1479 19.0317 45.1167 18.4878C47.9292 16.9199 49.064 14.3438 49.3315 11.2559C49.3711 10.7837 49.3237 10.2959 48.8354 10.0479ZM24.3262 37.8398C20.1196 34.4639 18.0791 33.3521 17.2358 33.3999C16.4482 33.4482 16.5898 34.3682 16.7632 34.9678C16.9443 35.5601 17.1812 35.9683 17.5117 36.4878C17.7402 36.832 17.8979 37.3442 17.2832 37.728C15.9282 38.584 13.5728 37.4399 13.4624 37.3838C10.7207 35.7358 8.42822 33.5601 6.81348 30.584C5.25342 27.7197 4.34766 24.6479 4.19775 21.3677C4.1582 20.5757 4.38672 20.2959 5.15869 20.1519C6.17529 19.96 7.22314 19.9199 8.23926 20.0718C12.5327 20.7119 16.1885 22.6719 19.2529 25.7759C21.002 27.5439 22.3252 29.6558 23.6885 31.7202C25.1377 33.9121 26.6978 36 28.6831 37.7119C29.3843 38.312 29.9434 38.7681 30.479 39.104C28.8643 39.2881 26.1699 39.3281 24.3262 37.8398ZM26.3433 24.6001C26.3433 24.248 26.6191 23.9678 26.9658 23.9678C27.0444 23.9678 27.1152 23.9839 27.1782 24.0078C27.2651 24.04 27.3438 24.0879 27.4067 24.1602C27.5171 24.272 27.5801 24.4321 27.5801 24.6001C27.5801 24.9521 27.3042 25.2319 26.9575 25.2319C26.6108 25.2319 26.3433 24.9521 26.3433 24.6001ZM32.6064 27.8799C32.2046 28.0479 31.8027 28.1919 31.4165 28.208C30.8179 28.2397 30.1641 27.9922 29.8096 27.688C29.2583 27.2158 28.8643 26.9521 28.6987 26.1279C28.6279 25.7759 28.6675 25.2319 28.7305 24.9199C28.8721 24.248 28.7144 23.8159 28.2495 23.4238C27.8716 23.104 27.3911 23.0161 26.8633 23.0161C26.666 23.0161 26.4849 22.9277 26.3511 22.856C26.1304 22.7441 25.9492 22.4639 26.1226 22.1201C26.1777 22.0078 26.4458 21.7358 26.5088 21.688C27.2256 21.272 28.0527 21.4077 28.8169 21.7197C29.5259 22.0161 30.0615 22.5601 30.834 23.3281C31.6216 24.2559 31.7632 24.5117 32.2124 25.208C32.5669 25.752 32.8901 26.312 33.1104 26.9521C33.2446 27.3521 33.0713 27.6802 32.6064 27.8799Z';

    const OPENAI_BLOSSOM_PATH =
      'M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399ZM470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174C414.178 218.353 448.346 222.223 470.901 244.776H470.899ZM357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144ZM264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693ZM203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357C208.868 378.789 195.138 347.261 203.391 316.454ZM244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502C301.495 497.322 267.327 493.452 244.772 470.9H244.775ZM450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982ZM512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318C506.805 336.887 520.536 368.415 512.282 399.221Z';

    const CLAUDE_PATH =
      'M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z';

    const ANTIGRAVITY_PATH =
      'M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z';

    let iconInstanceCounter = 0;

    // Styled strictly with DSH design tokens (matching PermissionSelect / ModelSelect
    // 28px toolbar chip chrome: no tinted fills or colored borders).
    const CSS_TEXT = [
      '.dsh-ext-engine-root{position:relative;display:inline-flex;align-items:center;flex:none}',
      '.dsh-ext-engine-trigger{display:inline-flex;align-items:center;justify-content:center;gap:2px;height:28px;min-width:28px;padding:0 4px;border:none;border-radius:var(--dsw-radius-sm,8px);outline:none;background:transparent;color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;transition:background-color 100ms ease,color 100ms ease}',
      '.dsh-ext-engine-trigger[data-single="true"]{padding:0;cursor:default}',
      '@media (hover:hover){.dsh-ext-engine-trigger:not([data-single="true"]):hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary,inherit)}}',
      '.dsh-ext-engine-trigger:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}',
      '.dsh-ext-engine-trigger:disabled{color:var(--dsw-alias-label-dimmed);opacity:.5;cursor:default}',
      '.dsh-ext-engine-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:20px;height:20px}',
      '.dsh-ext-engine-icon :is(svg,img){display:block;width:20px;height:20px}',
      '.dsh-ext-turn-agent-row{display:flex;align-items:center;margin:0}',
      '.dsh-ext-turn-agent{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:2px 8px 2px 6px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.18));border-radius:999px;background:var(--dsw-alias-bg-skeleton,rgba(128,128,128,0.06));color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;cursor:default;user-select:none}',
      '.dsh-ext-turn-agent:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:2px}',
      '.dsh-ext-turn-agent-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:14px;height:14px}',
      '.dsh-ext-turn-agent-icon :is(svg,img){display:block;width:14px;height:14px}',
      '.dsh-ext-turn-agent-name{font-weight:500;color:var(--dsw-alias-label-secondary,currentColor);white-space:nowrap}',
      '.dsh-ext-turn-agent-sep{opacity:.5;flex:none}',
      '.dsh-ext-turn-agent-model{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.85}',
      '.dsh-ext-action-agent{order:1;display:inline-flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;padding:4px;box-sizing:border-box;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:default}',
      '.dsh-ext-action-agent[data-placement="start"]{order:-1}',
      '.dsh-ext-action-agent:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe);outline-offset:2px}',
      '.dsh-ext-action-agent svg,.dsh-ext-action-agent img{width:16px;height:16px}',
      '.dsh-ext-engine-icon-native{color:var(--dsw-alias-label-primary,currentColor)}',
      '.dsh-ext-engine-chevron{display:inline-flex;align-items:center;flex:none;color:var(--dsw-alias-label-caption);transition:transform 120ms ease}',
      '.dsh-ext-engine-chevron svg{width:12px;height:12px;display:block}',
      '.dsh-ext-engine-trigger[aria-expanded="true"] .dsh-ext-engine-chevron{transform:rotate(180deg)}',
      '@keyframes dsh-ext-spin{to{transform:rotate(360deg)}}',
      '.dsh-ext-model-sync{order:-1;display:flex;align-items:center;gap:6px;padding:4px 10px 6px;margin:0 0 4px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.16));font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,0.8));user-select:none;pointer-events:none}',
      '.dsh-ext-model-sync-spinner{width:10px;height:10px;flex:none;border-radius:50%;border:1.5px solid currentColor;border-top-color:transparent;animation:dsh-ext-spin .75s linear infinite}',
      '.dsh-ext-settings{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary)}',
      '.dsh-ext-settings-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.dsh-ext-settings-heading{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.dsh-ext-settings-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-ext-settings-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-settings-head-actions{display:flex;align-items:center;gap:6px;flex:none}',
      '.dsh-ext-settings-link{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.25));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:16px;text-decoration:none;cursor:pointer;transition:background-color 100ms ease,color 100ms ease}',
      '@media (hover:hover){.dsh-ext-settings-link:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-ext-settings-link:focus-visible,.dsh-ext-settings-btn:focus-visible,.dsh-ext-settings-switch:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}',
      '.dsh-ext-settings-link svg{width:12px;height:12px;flex:none}',
      '.dsh-ext-settings-list{list-style:none;margin:4px 0 0;padding:0;display:flex;flex-direction:column;gap:8px}',
      '.dsh-ext-settings-grip{border:0;padding:2px;background:none;color:var(--dsw-alias-label-tertiary);font-size:18px;line-height:24px;cursor:grab}',
      '.dsh-ext-settings-grip:active{cursor:grabbing}',
      '.dsh-ext-settings-card[data-drop=before]{box-shadow:0 -3px var(--dsw-alias-state-business-primary,#4d6bfe)}',
      '.dsh-ext-settings-card[data-drop=after]{box-shadow:0 3px var(--dsw-alias-state-business-primary,#4d6bfe)}',
      '.dsh-ext-settings-card{border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));border-radius:var(--dsw-radius-xl,12px);padding:12px 14px;display:flex;flex-direction:column;gap:10px}',
      '.dsh-ext-settings-card[data-disabled="true"]{opacity:0.72}',
      '.dsh-ext-settings-row{display:flex;align-items:center;justify-content:space-between;gap:10px}',
      '.dsh-ext-settings-identity{display:flex;align-items:center;gap:10px;min-width:0;flex:1}',
      '.dsh-ext-settings-glyph{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-skeleton,rgba(128,128,128,0.1));flex:none}',
      '.dsh-ext-settings-nameblock{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.dsh-ext-settings-nameline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-ext-settings-name{font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-ext-settings-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-dimmed)}',
      '.dsh-ext-settings-dot[data-state="ready"]{background:var(--dsw-alias-state-success-primary,#22c55e)}',
      '.dsh-ext-settings-dot[data-state="unavailable"]{background:var(--dsw-alias-state-warn-primary,#f59e0b)}',
      '.dsh-ext-settings-dot[data-state="disabled"]{background:var(--dsw-alias-label-dimmed,#888)}',
      '.dsh-ext-settings-tag{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.22));border-radius:var(--dsw-radius-xs,4px);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-ext-settings-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-ext-settings-actions{display:flex;align-items:center;gap:6px;flex:none}',
      '.dsh-ext-settings-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.25));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;line-height:16px;cursor:pointer;transition:background-color 100ms ease,border-color 100ms ease}',
      '@media (hover:hover){.dsh-ext-settings-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-ext-settings-btn:disabled{opacity:0.45;cursor:default}',
      '.dsh-ext-settings-btn-primary{background:var(--dsw-alias-state-business-primary,#4d6bfe);border-color:transparent;color:#fff}',
      '@media (hover:hover){.dsh-ext-settings-btn-primary:hover:not(:disabled){background:var(--dsw-alias-state-business-primary,#4d6bfe);filter:brightness(1.06)}}',
      '.dsh-ext-settings-switch{position:relative;display:inline-flex;align-items:center;width:36px;height:20px;padding:2px;border:none;border-radius:999px;background:var(--dsw-alias-border-l3,rgba(128,128,128,0.35));cursor:pointer;transition:background-color 140ms ease;flex:none}',
      '.dsh-ext-settings-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary,#18181b))}',
      '.dsh-ext-settings-switch:disabled{opacity:0.5;cursor:default}',
      '.dsh-ext-settings-switch-thumb{width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-layer-1,#fff);transition:transform 140ms ease;transform:translateX(0)}',
      '.dsh-ext-settings-switch[aria-checked="true"] .dsh-ext-settings-switch-thumb{transform:translateX(16px)}',
      '.dsh-ext-settings-switch[data-size="md"]{width:32px;height:18px;padding:2px}',
      '.dsh-ext-settings-switch[data-size="md"] .dsh-ext-settings-switch-thumb{width:14px;height:14px}',
      '.dsh-ext-settings-switch[data-size="md"][aria-checked="true"] .dsh-ext-settings-switch-thumb{transform:translateX(14px)}',
      '.dsh-ext-settings-switch[data-size="sm"]{width:28px;height:16px;padding:2px}',
      '.dsh-ext-settings-switch[data-size="sm"] .dsh-ext-settings-switch-thumb{width:12px;height:12px}',
      '.dsh-ext-settings-switch[data-size="sm"][aria-checked="true"] .dsh-ext-settings-switch-thumb{transform:translateX(12px)}',
      '.dsh-ext-bridge-panel{display:flex;flex-direction:column;gap:8px;padding-top:4px;border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.16))}',
      '.dsh-ext-bridge-head{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.dsh-ext-bridge-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.dsh-ext-bridge-preset-bar{display:inline-flex;align-items:center;gap:6px;flex:none}',
      '.dsh-ext-bridge-head-controls{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none}',
      '.dsh-ext-bridge-reset-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 9px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 100ms ease,color 100ms ease,border-color 100ms ease,opacity 100ms ease}',
      '@media (hover:hover){.dsh-ext-bridge-reset-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3,rgba(128,128,128,0.35))}}',
      '.dsh-ext-bridge-reset-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe))}',
      '.dsh-ext-bridge-reset-btn:disabled{opacity:0.42;cursor:default}',
      '.dsh-ext-bridge-preset-label{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.dsh-ext-bridge-preset-tabs{display:inline-flex;align-items:center;gap:2px;padding:2px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.2));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,0.06))}',
      '.dsh-ext-bridge-preset-tab{appearance:none;display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 100ms ease,color 100ms ease}',
      '@media (hover:hover){.dsh-ext-bridge-preset-tab:hover{color:var(--dsw-alias-label-primary)}}',
      '.dsh-ext-bridge-preset-tab[data-active="true"]{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,0.06)}',
      '.dsh-ext-bridge-preset-select{height:28px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:16px;outline:none;cursor:pointer}',
      '.dsh-ext-bridge-preset-select:focus{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,0.45))}',
      '.dsh-ext-bridge-minimal{padding:12px 14px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.18));border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,0.05));font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dsh-ext-bridge-note{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-bridge-search-wrap{position:relative;display:flex;align-items:center;min-width:200px;flex:1;max-width:260px}',
      '.dsh-ext-bridge-search-icon{position:absolute;left:9px;width:13px;height:13px;color:var(--dsw-alias-label-tertiary);pointer-events:none;flex:none}',
      '.dsh-ext-bridge-search{width:100%;box-sizing:border-box;height:28px;padding:0 26px 0 28px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:16px;outline:none;transition:border-color 120ms ease}',
      '.dsh-ext-bridge-search::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-bridge-search:focus{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,0.45))}',
      '.dsh-ext-bridge-search-clear{position:absolute;right:5px;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border:none;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1;cursor:pointer;padding:0}',
      '@media (hover:hover){.dsh-ext-bridge-search-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-ext-bridge-cards{display:flex;flex-direction:column;gap:6px}',
      '.dsh-ext-bridge-card{border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.18));border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1,transparent);overflow:hidden}',
      '.dsh-ext-bridge-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:10px 12px}',
      '.dsh-ext-bridge-card-main{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}',
      '.dsh-ext-bridge-card-title-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.dsh-ext-bridge-card-title{font-size:12.5px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-ext-bridge-pill{display:inline-flex;align-items:center;padding:1px 6px;border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,0.1));font-size:11px;line-height:15px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}',
      '.dsh-ext-bridge-card-desc{margin:0;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-bridge-disclosure{appearance:none;display:inline-flex;align-items:center;gap:4px;align-self:flex-start;margin-top:2px;margin-left:-6px;padding:2px 6px;border:none;border-radius:var(--dsw-radius-xs,4px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;line-height:16px;font-weight:500;cursor:pointer;transition:background-color 100ms ease,color 100ms ease}',
      '@media (hover:hover){.dsh-ext-bridge-disclosure:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
      '.dsh-ext-bridge-chevron{display:inline-block;width:12px;height:12px;transition:transform 140ms ease;transform:rotate(0deg)}',
      '.dsh-ext-bridge-disclosure[aria-expanded="true"] .dsh-ext-bridge-chevron{transform:rotate(90deg)}',
      '.dsh-ext-bridge-card-body{border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.14));display:flex;flex-direction:column}',
      '.dsh-ext-bridge-subrow{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:8px 12px}',
      '.dsh-ext-bridge-subrow+.dsh-ext-bridge-subrow{border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.12))}',
      '.dsh-ext-bridge-subrow-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.dsh-ext-bridge-subrow-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;line-height:17px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-ext-bridge-subrow-desc{margin:0;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
      '.dsh-ext-bridge-meta-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-bridge-status-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-label-dimmed,#888)}',
      '.dsh-ext-bridge-status-dot[data-state="connected"]{background:var(--dsw-alias-state-success-primary,#22c55e)}',
      '.dsh-ext-bridge-status-dot[data-state="error"]{background:var(--dsw-alias-state-error-primary,#ef4444)}',
      '.dsh-ext-bridge-nested{background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,0.06));border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.12));max-height:220px;overflow-y:auto}',
      '.dsh-ext-bridge-item{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:7px 12px 7px 16px}',
      '.dsh-ext-bridge-item+.dsh-ext-bridge-item{border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.1))}',
      '.dsh-ext-bridge-item-name{font-size:11.5px;line-height:16px;font-weight:500;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-primary);word-break:break-word}',
      '.dsh-ext-bridge-empty{padding:10px 12px;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-settings-editor{border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.16));padding-top:10px;display:flex;flex-direction:column;gap:10px}',
      '.dsh-ext-settings-meta{display:grid;grid-template-columns:88px 1fr;gap:4px 10px;font-size:12px;line-height:18px}',
      '.dsh-ext-settings-meta-key{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-settings-meta-val{color:var(--dsw-alias-label-secondary);word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}',
      '.dsh-ext-settings-caps{display:flex;flex-wrap:wrap;gap:4px}',
      '.dsh-ext-settings-field{display:flex;flex-direction:column;gap:4px}',
      '.dsh-ext-settings-label{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-ext-settings-input{width:100%;box-sizing:border-box;height:32px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.28));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font-size:12.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;outline:none}',
      '.dsh-ext-settings-input:focus{border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}',
      '.dsh-ext-settings-hint{margin:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-settings-checkrow{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.dsh-ext-settings-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:2px}',
      '.dsh-ext-settings-feedback{font-size:12px;line-height:18px}',
      '.dsh-ext-settings-feedback[data-kind="ok"]{color:var(--dsw-alias-state-success-primary,#22c55e)}',
      '.dsh-ext-settings-feedback[data-kind="err"]{color:var(--dsw-alias-state-error-primary,#ef4444)}',
      '.dsh-ext-settings-empty{padding:24px 16px;text-align:center;font-size:13px;color:var(--dsw-alias-label-tertiary);border:0.5px dashed var(--dsw-alias-border-l2,rgba(128,128,128,0.2));border-radius:var(--dsw-radius-xl,12px)}',
      '.dsh-ext-settings-select{height:30px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,0.28));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:16px;outline:none;cursor:pointer;flex:none}',
      '.dsh-ext-settings-select option{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
      '.dsh-ext-settings-select:focus{border-color:var(--dsw-alias-state-business-primary,#4d6bfe)}',
      '.dsh-ext-settings-select:disabled{opacity:0.5;cursor:default}',
      '.dsh-ext-settings-prefs{border:0.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));border-radius:var(--dsw-radius-xl,12px);padding:10px 14px 12px;display:flex;flex-direction:column;gap:10px}',
      '.dsh-ext-settings-prefs-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.dsh-ext-settings-prefs-title{margin:0;font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap}',
      '.dsh-ext-settings-prefs-controls{display:flex;align-items:center;gap:14px;flex-wrap:wrap}',
      '.dsh-ext-settings-inline-toggle{display:inline-flex;align-items:center;gap:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dsh-ext-settings-inline-toggle[data-disabled="true"]{opacity:0.5}',
      '.dsh-ext-settings-preview-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;padding-top:10px;border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.16))}',
      '.dsh-ext-settings-preview-card{border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.16));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1,transparent));padding:8px 10px;display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dsh-ext-settings-preview-caption{font-size:11px;line-height:14px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-settings-preview-lines{display:flex;flex-direction:column;gap:4px}',
      '.dsh-ext-settings-preview-line{height:6px;border-radius:999px;background:var(--dsw-alias-border-l2,rgba(128,128,128,0.14))}',
      '.dsh-ext-settings-preview-subcard{height:16px;border:0.5px dashed var(--dsw-alias-border-l3,rgba(128,128,128,0.22));border-radius:5px;background:var(--dsw-alias-bg-skeleton,rgba(128,128,128,0.06))}',
      '.dsh-ext-settings-preview-actions{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;min-height:20px}',
      '.dsh-ext-settings-preview-dot{width:11px;height:11px;border-radius:3px;background:var(--dsw-alias-border-l2,rgba(128,128,128,0.18));flex:none}',
      '.dsh-ext-settings-preview-clock{margin-left:2px;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-settings-preview-inline-icon{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dsh-ext-settings-preview-inline-icon :is(svg,img){display:block;width:14px;height:14px}',
    ].join('');

    function ensureStyles() {
      if (typeof document === 'undefined') return;
      let style = document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`);
      if (!style) {
        style = document.createElement('style');
        style.dataset.plugin = 'dsh-external-agent-providers';
        style.dataset.pluginCss = STYLE_TAG_ID;
        document.head.appendChild(style);
      }
      style.textContent = CSS_TEXT;
    }

    /**
     * Build a tiny shared store that fetches registered external drivers from
     * `/api/dsh-external-agents/drivers` and refreshes automatically on
     * `llm/adapters-updated`, `llm/models-updated`, or `connection/reset`.
     */
    function resolveApiUrl(apiPath) {
      const relPath = String(apiPath || '').replace(/^\/+/, '');
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        try {
          return new URL(relPath, document.baseURI).href;
        } catch {}
      }
      return apiPath;
    }

    function triggerDriverModelsRefresh(driverId, options = {}) {
      if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return Promise.resolve({ refreshed: [], refreshing: false });
      }
      const body = {};
      if (typeof driverId === 'string' && driverId.trim()) body.driverId = driverId.trim();
      if (options?.force === true) body.force = true;
      return window
        .fetch(resolveApiUrl(DRIVERS_REFRESH_MODELS_API_PATH), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        .then((res) => (res && res.ok ? res.json() : null))
        .then((payload) => ({
          refreshed: Array.isArray(payload?.refreshed) ? payload.refreshed : [],
          refreshing: Boolean(payload?.refreshing),
        }))
        .catch(() => ({ refreshed: [], refreshing: false }));
    }

    function updateDriverConfigRequest(driverId, patch) {
      if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return Promise.reject(new Error('fetch unavailable'));
      }
      return window
        .fetch(resolveApiUrl(DRIVERS_CONFIG_API_PATH), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ driverId, ...patch }),
        })
        .then(async (res) => {
          const payload = await res.json().catch(() => null);
          if (!res.ok) {
            throw new Error(payload?.error || `HTTP ${res.status}`);
          }
          return payload;
        });
    }

    function updateDisplaySettingsRequest(displayPatch) {
      if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return Promise.reject(new Error('fetch unavailable'));
      }
      return window
        .fetch(resolveApiUrl(DRIVERS_CONFIG_API_PATH), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ display: displayPatch }),
        })
        .then(async (res) => {
          const payload = await res.json().catch(() => null);
          if (!res.ok) {
            throw new Error(payload?.error || `HTTP ${res.status}`);
          }
          return payload;
        });
    }

    function updateHandoffSettingsRequest(handoffPatch) {
      if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        return Promise.reject(new Error('fetch unavailable'));
      }
      return window
        .fetch(resolveApiUrl(DRIVERS_CONFIG_API_PATH), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ handoff: handoffPatch }),
        })
        .then(async (res) => {
          const payload = await res.json().catch(() => null);
          if (!res.ok) {
            throw new Error(payload?.error || `HTTP ${res.status}`);
          }
          return payload;
        });
    }

    function createDriversStore() {
      let snapshot = {
        drivers: [],
        loaded: false,
        refreshing: false,
        display: { ...DEFAULT_DISPLAY_SETTINGS },
        handoff: { ...DEFAULT_HANDOFF_SETTINGS },
      };
      let inFlight = null;
      let pendingRefresh = false;
      let displayVersion = 0;
      let handoffVersion = 0;
      const listeners = new Set();

      const notify = () => {
        for (const listener of listeners) {
          try { listener(); } catch {}
        }
      };

      const refresh = () => {
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
          if (!snapshot.loaded) {
            snapshot = {
              drivers: snapshot.drivers,
              loaded: true,
              refreshing: false,
              display: snapshot.display || { ...DEFAULT_DISPLAY_SETTINGS },
              handoff: snapshot.handoff || { ...DEFAULT_HANDOFF_SETTINGS },
            };
            notify();
          }
          return Promise.resolve(snapshot);
        }
        if (inFlight) {
          pendingRefresh = true;
          return inFlight;
        }
        const startedDisplayVersion = displayVersion;
        const startedHandoffVersion = handoffVersion;
        inFlight = window
          .fetch(resolveApiUrl(DRIVERS_API_PATH), { method: 'GET', credentials: 'same-origin' })
          .then((res) => (res && res.ok ? res.json() : null))
          .then((payload) => {
            if (payload && Array.isArray(payload.drivers)) {
              const refreshing =
                typeof payload.refreshing === 'boolean'
                  ? payload.refreshing
                  : payload.drivers.some((d) => Boolean(d?.refreshing));
              const display =
                startedDisplayVersion === displayVersion && payload.display
                  ? normalizeDisplaySettings(payload.display)
                  : snapshot.display || { ...DEFAULT_DISPLAY_SETTINGS };
              const handoff =
                startedHandoffVersion === handoffVersion && payload.handoff
                  ? normalizeHandoffSettings(payload.handoff)
                  : snapshot.handoff || { ...DEFAULT_HANDOFF_SETTINGS };
              snapshot = { drivers: payload.drivers, loaded: true, registryKnown: true, refreshing, display, handoff };
              notify();
            } else if (!snapshot.loaded) {
              snapshot = {
                drivers: snapshot.drivers,
                loaded: true,
                refreshing: false,
                display: snapshot.display || { ...DEFAULT_DISPLAY_SETTINGS },
                handoff: snapshot.handoff || { ...DEFAULT_HANDOFF_SETTINGS },
              };
              notify();
            }
            return snapshot;
          })
          .catch(() => {
            if (!snapshot.loaded) {
              snapshot = {
                drivers: snapshot.drivers,
                loaded: true,
                refreshing: false,
                display: snapshot.display || { ...DEFAULT_DISPLAY_SETTINGS },
                handoff: snapshot.handoff || { ...DEFAULT_HANDOFF_SETTINGS },
              };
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
        setDisplay: (display) => {
          displayVersion += 1;
          snapshot = {
            ...snapshot,
            display: normalizeDisplaySettings(display),
          };
          notify();
        },
        setHandoff: (handoff) => {
          handoffVersion += 1;
          snapshot = {
            ...snapshot,
            handoff: normalizeHandoffSettings(handoff),
          };
          notify();
        },
        refresh,
      };
    }

    const EMPTY_BRIDGE_CATALOG = Object.freeze({
      loaded: false,
      loading: false,
      globalEnabled: true,
      globalBridgeMcp: true,
      globalBridgeSkills: true,
      defaultPresetId: 'standard',
      presets: [],
      byPreset: {},
      skills: [],
      skillGroups: [],
      mcpServers: [],
      tools: [],
    });

    function createBridgeCatalogStore() {
      let snapshot = EMPTY_BRIDGE_CATALOG;
      const inFlightByKey = new Map();
      const listeners = new Set();
      const notify = () => {
        for (const listener of listeners) {
          try { listener(); } catch {}
        }
      };
      const refresh = (presetId) => {
        const requested = typeof presetId === 'string' && presetId.trim() ? presetId.trim() : '';
        const key = requested || '__default__';
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
          if (!snapshot.loaded) {
            snapshot = { ...EMPTY_BRIDGE_CATALOG, loaded: true, loading: false };
            notify();
          }
          return Promise.resolve(snapshot);
        }
        if (inFlightByKey.has(key)) return inFlightByKey.get(key);
        const prevEntry = requested ? snapshot.byPreset[requested] : null;
        snapshot = {
          ...snapshot,
          loading: true,
          ...(requested
            ? {
                byPreset: {
                  ...snapshot.byPreset,
                  [requested]: { ...(prevEntry || {}), loading: true },
                },
              }
            : {}),
        };
        notify();
        const apiUrl = requested
          ? `${resolveApiUrl(BRIDGE_CATALOG_API_PATH)}?presetId=${encodeURIComponent(requested)}`
          : resolveApiUrl(BRIDGE_CATALOG_API_PATH);
        const req = window
          .fetch(apiUrl, { method: 'GET', credentials: 'same-origin' })
          .then((res) => (res && res.ok ? res.json() : null))
          .then((payload) => {
            if (payload && typeof payload === 'object') {
              const resolvedPresetId =
                (typeof payload.presetId === 'string' && payload.presetId.trim()) ||
                requested ||
                snapshot.defaultPresetId ||
                'standard';
              const defaultPresetId =
                (typeof payload.defaultPresetId === 'string' && payload.defaultPresetId.trim()) ||
                snapshot.defaultPresetId ||
                resolvedPresetId;
              const presets = Array.isArray(payload.presets) && payload.presets.length > 0
                ? payload.presets
                : snapshot.presets;
              const entry = {
                loaded: true,
                loading: false,
                presetId: resolvedPresetId,
                bridgeSupported: payload.bridgeSupported !== false && resolvedPresetId !== 'minimal',
                skills: Array.isArray(payload.skills) ? payload.skills : [],
                skillGroups: Array.isArray(payload.skillGroups) ? payload.skillGroups : [],
                mcpServers: Array.isArray(payload.mcpServers) ? payload.mcpServers : [],
                tools: Array.isArray(payload.tools) ? payload.tools : [],
              };
              snapshot = {
                loaded: true,
                loading: false,
                globalEnabled: payload.globalEnabled !== false,
                globalBridgeMcp:
                  typeof payload.globalBridgeMcp === 'boolean'
                    ? payload.globalBridgeMcp
                    : snapshot.globalBridgeMcp,
                globalBridgeSkills:
                  typeof payload.globalBridgeSkills === 'boolean'
                    ? payload.globalBridgeSkills
                    : snapshot.globalBridgeSkills,
                defaultPresetId,
                presets,
                byPreset: {
                  ...snapshot.byPreset,
                  [resolvedPresetId]: entry,
                },
                skills: entry.skills,
                skillGroups: entry.skillGroups,
                mcpServers: entry.mcpServers,
                tools: entry.tools,
              };
            } else {
              throw new Error('Invalid bridge catalog response');
            }
            notify();
            return snapshot;
          })
          .catch(() => {
            snapshot = {
              ...snapshot,
              error: !requested || snapshot.error,
              loading: false,
              ...(requested
                ? {
                    byPreset: {
                      ...snapshot.byPreset,
                      [requested]: { ...prevEntry, error: true, loading: false },
                    },
                  }
                : {}),
            };
            notify();
            return snapshot;
          })
          .finally(() => {
            inFlightByKey.delete(key);
          });
        inFlightByKey.set(key, req);
        return req;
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

    function BridgeChevronIcon() {
      return h(
        'svg',
        {
          className: 'dsh-ext-bridge-chevron',
          viewBox: '0 0 12 12',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M4.5 2.5 8 6 4.5 9.5' }),
      );
    }

    function BridgeSearchIcon() {
      return h(
        'svg',
        {
          className: 'dsh-ext-bridge-search-icon',
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 7, cy: 7, r: 4.5 }),
        h('path', { d: 'm10.5 10.5 3 3' }),
      );
    }

    function SettingsSwitch({ checked, label, disabled, size, onClick, testAttr }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          className: 'dsh-ext-settings-switch',
          'data-size': size || undefined,
          'aria-checked': Boolean(checked),
          'aria-label': label,
          disabled: Boolean(disabled),
          onClick,
          ...(testAttr || {}),
        },
        h('span', { className: 'dsh-ext-settings-switch-thumb', 'aria-hidden': 'true' }),
      );
    }

    function ProviderBridgeDefaultsEditor({
      driver,
      catalog,
      presets,
      selectedPresetId,
      onSelectPreset,
      drafts,
      setDrafts,
      canResetPreset,
      onResetPreset,
      onDirty,
      t,
    }) {
      const [query, setQuery] = React.useState('');
      const [openHostContext, setOpenHostContext] = React.useState(false);
      const [openSkills, setOpenSkills] = React.useState(false);
      const [openSkillGroups, setOpenSkillGroups] = React.useState(() => ({}));
      const [openMcp, setOpenMcp] = React.useState(false);
      const [openMcpServers, setOpenMcpServers] = React.useState(() => ({}));
      const [openTools, setOpenTools] = React.useState(false);
      const [openToolGroups, setOpenToolGroups] = React.useState(() => ({}));

      const presetList = Array.isArray(presets) ? presets : [];
      const bridgeSupported =
        selectedPresetId !== 'minimal' && catalog?.bridgeSupported !== false;

      const normalizedQuery = query.trim().toLowerCase();
      const searching = normalizedQuery.length > 0;
      const matchesText = (...values) =>
        !searching ||
        values.some((v) => typeof v === 'string' && v.toLowerCase().includes(normalizedQuery));

      const updateDrafts = (updater) => {
        setDrafts((prev) => updater(prev));
        if (typeof onDirty === 'function') onDirty();
      };

      const supportsMcp = driver.capabilities?.mcpServers !== false;
      const nativeSkills = driver.capabilities?.skills === true;
      const supportsSkills = nativeSkills || supportsMcp;

      const disabledSkillsSet = new Set(drafts.disabledSkills || EMPTY_STRING_LIST);
      const disabledMcpSet = new Set(drafts.disabledMcpServers || EMPTY_STRING_LIST);
      const disabledToolsSet = new Set(drafts.disabledTools || EMPTY_STRING_LIST);

      const skillGroups = Array.isArray(catalog?.skillGroups) ? catalog.skillGroups : [];
      const allSkills = Array.isArray(catalog?.skills) ? catalog.skills : [];
      const mcpServers = Array.isArray(catalog?.mcpServers) ? catalog.mcpServers : [];
      const allTools = Array.isArray(catalog?.tools) ? catalog.tools : [];
      if (disabledToolsSet.delete('team_task_*')) {
        for (const { name } of allTools) {
          if (!name.startsWith('team_task_')) continue;
          if (disabledToolsSet.has('!' + name)) disabledToolsSet.delete(name);
          else disabledToolsSet.add(name);
        }
      }
      const officialTools = allTools.filter((tool) => Boolean(tool?.tag));
      const userTools = allTools.filter((tool) => !tool?.tag);

      const hostContextOptionsCount = supportsMcp ? 2 : 1;
      const hostContextEnabledCount = Number(drafts.hostContext) + Number(supportsMcp && drafts.historyRecall);
      const hostContextCardChecked = hostContextEnabledCount > 0;

      const enabledSkillsCount = supportsSkills && drafts.skills
        ? allSkills.filter((skill) => !disabledSkillsSet.has(skill.name)).length
        : 0;
      const enabledMcpCount = supportsMcp && drafts.mcp
        ? mcpServers.filter((srv) => srv.enabled !== false && !disabledMcpSet.has(srv.name)).length
        : 0;
      const enabledToolsCount = supportsMcp && drafts.tools
        ? allTools.filter((tool) => !disabledToolsSet.has(tool.name)).length
        : 0;

      const toggleListNames = (field, names, enable) => {
        updateDrafts((prev) => {
          const nextSet = new Set(prev[field] || EMPTY_STRING_LIST);
          const taskRule = field === 'disabledTools' && nextSet.has('team_task_*');
          for (const name of names) {
            if (taskRule && name.startsWith('team_task_')) {
              if (enable) nextSet.add('!' + name);
              else nextSet.delete('!' + name);
            } else if (enable) nextSet.delete(name);
            else nextSet.add(name);
          }
          const nextList = Array.from(nextSet).sort();
          return { ...prev, [field]: nextList };
        });
      };

      const showHostContextCard =
        !searching ||
        matchesText(
          t('settings.bridge.hostContext'),
          t('settings.bridge.hostContextHint'),
          t('settings.bridge.hostInfo'),
          t('settings.bridge.hostInfoHint'),
          t('settings.bridge.historyRecall'),
          t('settings.bridge.historyRecallHint'),
        );

      const filteredSkillGroups = skillGroups
        .map((group) => {
          const groupMatch = matchesText(group.label, group.id);
          const items = (group.skills || []).filter(
            (skill) => groupMatch || matchesText(skill.name, skill.description, skill.source),
          );
          if (!searching) return { ...group, filteredSkills: group.skills || [] };
          return items.length > 0 ? { ...group, filteredSkills: items } : null;
        })
        .filter(Boolean);
      const showSkillsCard =
        !searching ||
        matchesText(t('settings.bridge.skills'), t('settings.bridge.skillsHint')) ||
        filteredSkillGroups.length > 0;

      const filteredMcpServers = mcpServers
        .map((srv) => {
          const srvMatch = matchesText(srv.name, srv.transport, srv.status);
          const interfaces = (srv.tools || []).filter(
            (item) => srvMatch || matchesText(item.name, item.description),
          );
          if (!searching) return { ...srv, filteredTools: srv.tools || [] };
          return srvMatch || interfaces.length > 0 ? { ...srv, filteredTools: interfaces } : null;
        })
        .filter(Boolean);
      const showMcpCard =
        !searching ||
        matchesText(t('settings.bridge.mcp'), t('settings.bridge.mcpHint')) ||
        filteredMcpServers.length > 0;

      const toolGroups = [
        {
          id: 'official',
          label: t('settings.bridge.officialTools'),
          hint: t('settings.bridge.officialToolsHint'),
          tools: officialTools,
        },
        {
          id: 'user',
          label: t('settings.bridge.userTools'),
          hint: t('settings.bridge.userToolsHint'),
          tools: userTools,
        },
      ].filter((group) => group.tools.length > 0);

      const filteredToolGroups = toolGroups
        .map((group) => {
          const groupMatch = matchesText(group.label, group.hint);
          const items = group.tools.filter(
            (tool) => groupMatch || matchesText(tool.name, tool.description, tool.tag),
          );
          if (!searching) return { ...group, filteredTools: group.tools };
          return items.length > 0 ? { ...group, filteredTools: items } : null;
        })
        .filter(Boolean);
      const showToolsCard =
        !searching ||
        matchesText(t('settings.bridge.tools'), t('settings.bridge.toolsHint')) ||
        filteredToolGroups.length > 0;

      const anyVisibleCard = showHostContextCard || showSkillsCard || showMcpCard || showToolsCard;
      const useTabs = presetList.length > 1 && presetList.length <= 4;
      const useSelect = presetList.length > 4;

      return h(
        'div',
        { className: 'dsh-ext-bridge-panel', 'data-dsh-settings-bridge-defaults': driver.id },
        h(
          'div',
          { className: 'dsh-ext-bridge-head' },
          h(
            'div',
            { className: 'dsh-ext-settings-field' },
            h('span', { className: 'dsh-ext-settings-label' }, t('settings.bridge.title')),
            h('p', { className: 'dsh-ext-settings-hint' }, t('settings.bridge.hint')),
          ),
          h(
            'div',
            { className: 'dsh-ext-bridge-head-controls' },
            presetList.length > 1
            ? h(
                'div',
                { className: 'dsh-ext-bridge-preset-bar' },
                h('span', { className: 'dsh-ext-bridge-preset-label' }, t('settings.bridge.presetLabel')),
                useTabs
                  ? h(
                      'div',
                      {
                        className: 'dsh-ext-bridge-preset-tabs',
                        role: 'tablist',
                        'aria-label': t('settings.bridge.presetLabel'),
                        'data-dsh-settings-bridge-presets': driver.id,
                      },
                      presetList.map((preset) => {
                        const active = preset.id === selectedPresetId;
                        const label = preset.isDefault
                          ? `${preset.name || preset.id} (${t('settings.bridge.presetDefault')})`
                          : preset.name || preset.id;
                        return h(
                          'button',
                          {
                            key: preset.id,
                            type: 'button',
                            role: 'tab',
                            className: 'dsh-ext-bridge-preset-tab',
                            'aria-selected': active,
                            'data-active': active ? 'true' : undefined,
                            'data-dsh-settings-bridge-preset': preset.id,
                            onClick: () => onSelectPreset(preset.id),
                          },
                          label,
                        );
                      }),
                    )
                  : useSelect
                    ? h(
                        'select',
                        {
                          className: 'dsh-ext-bridge-preset-select',
                          'aria-label': t('settings.bridge.presetLabel'),
                          'data-dsh-settings-bridge-preset-select': driver.id,
                          value: selectedPresetId,
                          onChange: (event) => onSelectPreset(event.target.value),
                        },
                        presetList.map((preset) =>
                          h(
                            'option',
                            { key: preset.id, value: preset.id },
                            preset.isDefault
                              ? `${preset.name || preset.id} (${t('settings.bridge.presetDefault')})`
                              : preset.name || preset.id,
                          ),
                        ),
                      )
                    : null,
              )
            : null,
            bridgeSupported && typeof onResetPreset === 'function'
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ext-bridge-reset-btn',
                    'data-dsh-settings-bridge-reset': driver.id,
                    title: t('settings.bridge.resetTitle'),
                    disabled: !canResetPreset,
                    onClick: onResetPreset,
                  },
                  t('settings.bridge.reset'),
                )
              : null,
          ),
        ),
        !bridgeSupported
          ? h(
              'div',
              {
                className: 'dsh-ext-bridge-minimal',
                'data-dsh-settings-bridge-minimal': 'true',
              },
              t('settings.bridge.minimalUnsupported'),
            )
          : h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'dsh-ext-bridge-toolbar' },
                h('p', { className: 'dsh-ext-bridge-note' }, t('settings.bridge.scopeNote')),
                h(
                  'div',
                  { className: 'dsh-ext-bridge-search-wrap' },
                  h(BridgeSearchIcon),
                  h('input', {
                    type: 'text',
                    className: 'dsh-ext-bridge-search',
                    'data-dsh-settings-bridge-search': driver.id,
                    value: query,
                    placeholder: t('settings.bridge.searchPlaceholder'),
                    'aria-label': t('settings.bridge.searchPlaceholder'),
                    onChange: (event) => setQuery(event.target.value),
                  }),
                  query
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsh-ext-bridge-search-clear',
                          'aria-label': 'Clear',
                          onClick: () => setQuery(''),
                        },
                        '×',
                      )
                    : null,
                ),
              ),
              !anyVisibleCard
                ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.searchEmpty'))
                : h(
                    'div',
                    { className: 'dsh-ext-bridge-cards' },
                    showHostContextCard
                      ? h(
                    'div',
                    { className: 'dsh-ext-bridge-card', 'data-dsh-bridge-card': 'host-context' },
                    h(
                      'div',
                      { className: 'dsh-ext-bridge-card-head' },
                      h(
                        'div',
                        { className: 'dsh-ext-bridge-card-main' },
                        h(
                          'div',
                          { className: 'dsh-ext-bridge-card-title-row' },
                          h('span', { className: 'dsh-ext-bridge-card-title' }, t('settings.bridge.hostContext')),
                          h('span', { className: 'dsh-ext-bridge-pill' }, `${hostContextEnabledCount}/${hostContextOptionsCount}`),
                        ),
                        h('p', { className: 'dsh-ext-bridge-card-desc' }, t('settings.bridge.hostContextHint')),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsh-ext-bridge-disclosure',
                            'aria-expanded': searching || openHostContext,
                            onClick: () => setOpenHostContext((prev) => !prev),
                          },
                          h(BridgeChevronIcon),
                          searching || openHostContext
                            ? t('settings.bridge.hideOptions')
                            : t('settings.bridge.showOptions'),
                        ),
                      ),
                      h(SettingsSwitch, {
                        checked: hostContextCardChecked,
                        label: t('settings.bridge.hostContext'),
                        size: 'md',
                        testAttr: { 'data-dsh-settings-bridge-toggle': 'host-context' },
                        onClick: () =>
                          updateDrafts((prev) => {
                            if (!supportsMcp) return { ...prev, hostContext: !prev.hostContext };
                            const nextOn = !(prev.hostContext || prev.historyRecall);
                            return { ...prev, hostContext: nextOn, historyRecall: nextOn };
                          }),
                      }),
                    ),
                    searching || openHostContext
                      ? h(
                          'div',
                          { className: 'dsh-ext-bridge-card-body' },
                          h(
                            'div',
                            { className: 'dsh-ext-bridge-subrow' },
                            h(
                              'div',
                              { className: 'dsh-ext-bridge-subrow-main' },
                              h('span', { className: 'dsh-ext-bridge-subrow-title' }, t('settings.bridge.hostInfo')),
                              h('p', { className: 'dsh-ext-bridge-subrow-desc' }, t('settings.bridge.hostInfoHint')),
                            ),
                            h(SettingsSwitch, {
                              checked: drafts.hostContext,
                              label: t('settings.bridge.hostInfo'),
                              size: 'sm',
                              testAttr: { 'data-dsh-settings-bridge-toggle': 'host-info' },
                              onClick: () => updateDrafts((prev) => ({ ...prev, hostContext: !prev.hostContext })),
                            }),
                          ),
                          h(
                            'div',
                            { className: 'dsh-ext-bridge-subrow' },
                            h(
                              'div',
                              { className: 'dsh-ext-bridge-subrow-main' },
                              h('span', { className: 'dsh-ext-bridge-subrow-title' }, t('settings.bridge.historyRecall')),
                              h('p', { className: 'dsh-ext-bridge-subrow-desc' }, t('settings.bridge.historyRecallHint')),
                            ),
                            h(SettingsSwitch, {
                              checked: supportsMcp && drafts.historyRecall,
                              label: t('settings.bridge.historyRecall'),
                              size: 'sm',
                              disabled: !supportsMcp,
                              testAttr: { 'data-dsh-settings-bridge-toggle': 'history-recall' },
                              onClick: () => updateDrafts((prev) => ({ ...prev, historyRecall: !prev.historyRecall })),
                            }),
                          ),
                        )
                      : null,
                  )
                : null,
              showSkillsCard
                ? h(
                    'div',
                    { className: 'dsh-ext-bridge-card', 'data-dsh-bridge-card': 'skills' },
                    h(
                      'div',
                      { className: 'dsh-ext-bridge-card-head' },
                      h(
                        'div',
                        { className: 'dsh-ext-bridge-card-main' },
                        h(
                          'div',
                          { className: 'dsh-ext-bridge-card-title-row' },
                          h('span', { className: 'dsh-ext-bridge-card-title' }, t('settings.bridge.skills')),
                          allSkills.length > 0
                            ? h('span', { className: 'dsh-ext-bridge-pill' }, `${enabledSkillsCount}/${allSkills.length}`)
                            : null,
                        ),
                        h(
                          'p',
                          { className: 'dsh-ext-bridge-card-desc' },
                          t(nativeSkills ? 'settings.bridge.skillsHint' : supportsMcp ? 'settings.bridge.skillToolHint' : 'settings.bridge.unsupportedSkills'),
                        ),
                        supportsSkills && filteredSkillGroups.length > 0
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ext-bridge-disclosure',
                                'aria-expanded': searching || openSkills,
                                onClick: () => setOpenSkills((prev) => !prev),
                              },
                              h(BridgeChevronIcon),
                              searching || openSkills
                                ? t('settings.bridge.skillsHideGroups')
                                : t('settings.bridge.skillsShowGroups'),
                            )
                          : null,
                      ),
                      h(SettingsSwitch, {
                        checked: supportsSkills && drafts.skills,
                        label: t('settings.bridge.skills'),
                        disabled: !supportsSkills,
                        size: 'md',
                        testAttr: { 'data-dsh-settings-bridge-toggle': 'skills' },
                        onClick: () => updateDrafts((prev) => ({ ...prev, skills: !prev.skills })),
                      }),
                    ),
                    supportsSkills && (searching || openSkills)
                      ? h(
                          'div',
                          { className: 'dsh-ext-bridge-card-body' },
                          catalog?.loading && !catalog?.loaded
                            ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.loading'))
                            : filteredSkillGroups.length === 0
                              ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.skillsEmpty'))
                              : filteredSkillGroups.map((group) => {
                                  const groupNames = group.filteredSkills.map(skill => skill.name);
                                  const groupEnabledCount = groupNames.filter((name) => !disabledSkillsSet.has(name)).length;
                                  const groupOpen = searching || Boolean(openSkillGroups[group.id]);
                                  return h(
                                    'div',
                                    { key: group.id, className: 'dsh-ext-bridge-subrow', style: { flexDirection: 'column', gap: 0, padding: 0 } },
                                    h(
                                      'div',
                                      { className: 'dsh-ext-bridge-subrow', style: { width: '100%', boxSizing: 'border-box' } },
                                      h(
                                        'div',
                                        { className: 'dsh-ext-bridge-subrow-main' },
                                        h(
                                          'div',
                                          { className: 'dsh-ext-bridge-subrow-title' },
                                          h('span', null, group.label),
                                          h(
                                            'span',
                                            { className: 'dsh-ext-bridge-pill' },
                                            t('settings.bridge.skillsCount', {
                                              enabled: groupEnabledCount,
                                              total: groupNames.length,
                                            }),
                                          ),
                                        ),
                                        h(
                                          'button',
                                          {
                                            type: 'button',
                                            className: 'dsh-ext-bridge-disclosure',
                                            'aria-expanded': groupOpen,
                                            onClick: () =>
                                              setOpenSkillGroups((prev) => ({ ...prev, [group.id]: !prev[group.id] })),
                                          },
                                          h(BridgeChevronIcon),
                                          groupOpen
                                            ? t('settings.bridge.skillsHideItems')
                                            : t('settings.bridge.skillsShowItems'),
                                        ),
                                      ),
                                      h(SettingsSwitch, {
                                        checked: groupEnabledCount > 0,
                                        label: group.label,
                                        size: 'sm',
                                        disabled: !drafts.skills,
                                        onClick: () => toggleListNames('disabledSkills', groupNames, groupEnabledCount === 0),
                                      }),
                                    ),
                                    groupOpen
                                      ? h(
                                          'div',
                                          { className: 'dsh-ext-bridge-nested', style: { width: '100%' } },
                                          (group.filteredSkills || []).map((skill) => {
                                            const skillOn = !disabledSkillsSet.has(skill.name);
                                            return h(
                                              'div',
                                              { key: skill.name, className: 'dsh-ext-bridge-item' },
                                              h(
                                                'div',
                                                { className: 'dsh-ext-bridge-subrow-main' },
                                                h(
                                                  'div',
                                                  { className: 'dsh-ext-bridge-subrow-title' },
                                                  h('span', { className: 'dsh-ext-bridge-item-name' }, skill.name),
                                                  skill.source
                                                    ? h('span', { className: 'dsh-ext-bridge-pill' }, skill.source)
                                                    : null,
                                                ),
                                                skill.description
                                                  ? h('p', { className: 'dsh-ext-bridge-subrow-desc' }, skill.description)
                                                  : null,
                                              ),
                                              h(SettingsSwitch, {
                                                checked: skillOn,
                                                label: skill.name,
                                                size: 'sm',
                                                disabled: !drafts.skills,
                                                testAttr: { 'data-dsh-settings-skill-toggle': skill.name },
                                                onClick: () => toggleListNames('disabledSkills', [skill.name], !skillOn),
                                              }),
                                            );
                                          }),
                                        )
                                      : null,
                                  );
                                }),
                        )
                      : null,
                  )
                : null,
              showMcpCard
                ? h(
                    'div',
                    { className: 'dsh-ext-bridge-card', 'data-dsh-bridge-card': 'mcp' },
                    h(
                      'div',
                      { className: 'dsh-ext-bridge-card-head' },
                      h(
                        'div',
                        { className: 'dsh-ext-bridge-card-main' },
                        h(
                          'div',
                          { className: 'dsh-ext-bridge-card-title-row' },
                          h('span', { className: 'dsh-ext-bridge-card-title' }, t('settings.bridge.mcp')),
                          mcpServers.length > 0
                            ? h(
                                'span',
                                { className: 'dsh-ext-bridge-pill' },
                                t('settings.bridge.mcpCount', {
                                  enabled: enabledMcpCount,
                                  total: mcpServers.length,
                                }),
                              )
                            : null,
                        ),
                        h(
                          'p',
                          { className: 'dsh-ext-bridge-card-desc' },
                          supportsMcp ? t('settings.bridge.mcpHint') : t('settings.bridge.unsupportedMcp'),
                        ),
                        supportsMcp && filteredMcpServers.length > 0
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ext-bridge-disclosure',
                                'aria-expanded': searching || openMcp,
                                onClick: () => setOpenMcp((prev) => !prev),
                              },
                              h(BridgeChevronIcon),
                              searching || openMcp
                                ? t('settings.bridge.mcpHideServers')
                                : t('settings.bridge.mcpShowServers'),
                            )
                          : null,
                      ),
                      h(SettingsSwitch, {
                        checked: supportsMcp && drafts.mcp,
                        label: t('settings.bridge.mcp'),
                        disabled: !supportsMcp,
                        size: 'md',
                        testAttr: { 'data-dsh-settings-bridge-toggle': 'mcp' },
                        onClick: () => updateDrafts((prev) => ({ ...prev, mcp: !prev.mcp })),
                      }),
                    ),
                    supportsMcp && (searching || openMcp)
                      ? h(
                          'div',
                          { className: 'dsh-ext-bridge-card-body' },
                          catalog?.loading && !catalog?.loaded
                            ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.loading'))
                            : filteredMcpServers.length === 0
                              ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.mcpEmpty'))
                              : filteredMcpServers.map((srv) => {
                                  const srvUsable = srv.enabled !== false;
                                  const srvOn = srvUsable && !disabledMcpSet.has(srv.name);
                                  const srvOpen = searching || Boolean(openMcpServers[srv.name]);
                                  const count = typeof srv.toolCount === 'number' ? srv.toolCount : (srv.tools || []).length;
                                  const reasonText = srv.disabledReason
                                    ? t(`settings.bridge.mcpReason.${srv.disabledReason}`)
                                    : null;
                                  return h(
                                    'div',
                                    { key: srv.name, className: 'dsh-ext-bridge-subrow', style: { flexDirection: 'column', gap: 0, padding: 0 } },
                                    h(
                                      'div',
                                      { className: 'dsh-ext-bridge-subrow', style: { width: '100%', boxSizing: 'border-box' } },
                                      h(
                                        'div',
                                        { className: 'dsh-ext-bridge-subrow-main' },
                                        h(
                                          'div',
                                          { className: 'dsh-ext-bridge-subrow-title' },
                                          h('span', null, srv.name),
                                          h('span', { className: 'dsh-ext-bridge-pill' }, srv.transport || 'stdio'),
                                          count > 0
                                            ? h('span', { className: 'dsh-ext-bridge-pill' }, t('settings.bridge.mcpToolCount', { count }))
                                            : null,
                                        ),
                                        h(
                                          'div',
                                          { className: 'dsh-ext-bridge-meta-line' },
                                          srv.status
                                            ? h(
                                                React.Fragment,
                                                null,
                                                h('span', { className: 'dsh-ext-bridge-status-dot', 'data-state': srv.status, 'aria-hidden': 'true' }),
                                                h('span', null, srv.status),
                                              )
                                            : null,
                                          reasonText ? h('span', null, reasonText) : null,
                                          (srv.filteredTools || []).length > 0
                                            ? h(
                                                'button',
                                                {
                                                  type: 'button',
                                                  className: 'dsh-ext-bridge-disclosure',
                                                  style: { marginTop: 0, marginLeft: 0 },
                                                  'aria-expanded': srvOpen,
                                                  onClick: () =>
                                                    setOpenMcpServers((prev) => ({ ...prev, [srv.name]: !prev[srv.name] })),
                                                },
                                                h(BridgeChevronIcon),
                                                srvOpen
                                                  ? t('settings.bridge.mcpHideInterfaces')
                                                  : t('settings.bridge.mcpShowInterfaces'),
                                              )
                                            : null,
                                        ),
                                      ),
                                      h(SettingsSwitch, {
                                        checked: srvOn,
                                        label: srv.name,
                                        size: 'sm',
                                        disabled: !drafts.mcp || !srvUsable,
                                        testAttr: { 'data-dsh-settings-mcp-toggle': srv.name },
                                        onClick: () => toggleListNames('disabledMcpServers', [srv.name], !srvOn),
                                      }),
                                    ),
                                    srvOpen
                                      ? h(
                                          'div',
                                          { className: 'dsh-ext-bridge-nested', style: { width: '100%' } },
                                          (srv.filteredTools || []).length === 0
                                            ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.mcpInterfacesEmpty'))
                                            : (srv.filteredTools || []).map((item) =>
                                                h(
                                                  'div',
                                                  { key: item.fullName || item.name, className: 'dsh-ext-bridge-item' },
                                                  h(
                                                    'div',
                                                    { className: 'dsh-ext-bridge-subrow-main' },
                                                    h('span', { className: 'dsh-ext-bridge-item-name' }, item.name),
                                                    item.description
                                                      ? h('p', { className: 'dsh-ext-bridge-subrow-desc' }, item.description)
                                                      : null,
                                                  ),
                                                ),
                                              ),
                                        )
                                      : null,
                                  );
                                }),
                        )
                      : null,
                  )
                : null,
              showToolsCard
                ? h(
                    'div',
                    { className: 'dsh-ext-bridge-card', 'data-dsh-bridge-card': 'tools' },
                    h(
                      'div',
                      { className: 'dsh-ext-bridge-card-head' },
                      h(
                        'div',
                        { className: 'dsh-ext-bridge-card-main' },
                        h(
                          'div',
                          { className: 'dsh-ext-bridge-card-title-row' },
                          h('span', { className: 'dsh-ext-bridge-card-title' }, t('settings.bridge.tools')),
                          allTools.length > 0
                            ? h('span', { className: 'dsh-ext-bridge-pill' }, `${enabledToolsCount}/${allTools.length}`)
                            : null,
                        ),
                        h(
                          'p',
                          { className: 'dsh-ext-bridge-card-desc' },
                          supportsMcp ? t('settings.bridge.toolsHint') : t('settings.bridge.unsupportedMcp'),
                        ),
                        supportsMcp && filteredToolGroups.length > 0
                          ? h(
                              'button',
                              {
                                type: 'button',
                                className: 'dsh-ext-bridge-disclosure',
                                'aria-expanded': searching || openTools,
                                onClick: () => setOpenTools((prev) => !prev),
                              },
                              h(BridgeChevronIcon),
                              searching || openTools
                                ? t('settings.bridge.toolsHideGroups')
                                : t('settings.bridge.toolsShowGroups'),
                            )
                          : null,
                      ),
                      h(SettingsSwitch, {
                        checked: supportsMcp && drafts.tools,
                        label: t('settings.bridge.tools'),
                        disabled: !supportsMcp,
                        size: 'md',
                        testAttr: { 'data-dsh-settings-bridge-toggle': 'tools' },
                        onClick: () => updateDrafts((prev) => ({ ...prev, tools: !prev.tools })),
                      }),
                    ),
                    supportsMcp && (searching || openTools)
                      ? h(
                          'div',
                          { className: 'dsh-ext-bridge-card-body' },
                          catalog?.loading && !catalog?.loaded
                            ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.loading'))
                            : filteredToolGroups.length === 0
                              ? h('div', { className: 'dsh-ext-bridge-empty' }, t('settings.bridge.toolsEmpty'))
                              : filteredToolGroups.map((group) => {
                                  const groupNames = group.filteredTools.map(tool => tool.name);
                                  const groupEnabledCount = groupNames.filter((name) => !disabledToolsSet.has(name)).length;
                                  const groupOpen = searching || Boolean(openToolGroups[group.id]);
                                  return h(
                                    'div',
                                    { key: group.id, className: 'dsh-ext-bridge-subrow', style: { flexDirection: 'column', gap: 0, padding: 0 } },
                                    h(
                                      'div',
                                      { className: 'dsh-ext-bridge-subrow', style: { width: '100%', boxSizing: 'border-box' } },
                                      h(
                                        'div',
                                        { className: 'dsh-ext-bridge-subrow-main' },
                                        h(
                                          'div',
                                          { className: 'dsh-ext-bridge-subrow-title' },
                                          h('span', null, group.label),
                                          h('span', { className: 'dsh-ext-bridge-pill' }, `${groupEnabledCount}/${groupNames.length}`),
                                        ),
                                        h('p', { className: 'dsh-ext-bridge-subrow-desc' }, group.hint),
                                        h(
                                          'button',
                                          {
                                            type: 'button',
                                            className: 'dsh-ext-bridge-disclosure',
                                            'aria-expanded': groupOpen,
                                            onClick: () =>
                                              setOpenToolGroups((prev) => ({ ...prev, [group.id]: !prev[group.id] })),
                                          },
                                          h(BridgeChevronIcon),
                                          groupOpen
                                            ? t('settings.bridge.toolsHideItems')
                                            : t('settings.bridge.toolsShowItems'),
                                        ),
                                      ),
                                      h(SettingsSwitch, {
                                        checked: groupEnabledCount > 0,
                                        label: group.label,
                                        size: 'sm',
                                        disabled: !drafts.tools,
                                        onClick: () => toggleListNames('disabledTools', groupNames, groupEnabledCount === 0),
                                      }),
                                    ),
                                    groupOpen
                                      ? h(
                                          'div',
                                          { className: 'dsh-ext-bridge-nested', style: { width: '100%' } },
                                          (group.filteredTools || []).map((tool) => {
                                            const toolOn = !disabledToolsSet.has(tool.name);
                                            return h(
                                              'div',
                                              { key: tool.name, className: 'dsh-ext-bridge-item' },
                                              h(
                                                'div',
                                                { className: 'dsh-ext-bridge-subrow-main' },
                                                h(
                                                  'div',
                                                  { className: 'dsh-ext-bridge-subrow-title' },
                                                  h('span', { className: 'dsh-ext-bridge-item-name' }, tool.name),
                                                  tool.tag
                                                    ? h('span', { className: 'dsh-ext-bridge-pill' }, tool.tag)
                                                    : null,
                                                ),
                                                tool.description
                                                  ? h('p', { className: 'dsh-ext-bridge-subrow-desc' }, tool.description)
                                                  : null,
                                              ),
                                              h(SettingsSwitch, {
                                                checked: toolOn,
                                                label: tool.name,
                                                size: 'sm',
                                                disabled: !drafts.tools,
                                                testAttr: { 'data-dsh-settings-tool-toggle': tool.name },
                                                onClick: () => toggleListNames('disabledTools', [tool.name], !toolOn),
                                              }),
                                            );
                                          }),
                                        )
                                      : null,
                                  );
                                }),
                        )
                      : null,
                  )
                : null,
            ),
          ),
      );
    }

    function GenericTerminalIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'var(--dsw-alias-label-primary, currentColor)',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          width: 16,
          height: 16,
          'aria-hidden': 'true',
        },
        h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
        h('path', { d: 'M5 6.5 7.2 8.5 5 10.5' }),
        h('path', { d: 'M8.5 10.5h2.5' }),
      );
    }

    const MAX_ICON_PAYLOAD_LENGTH = 64 * 1024;
    const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;

    function isSafeRasterDataUrl(url) {
      const trimmed = typeof url === 'string' ? url.trim() : '';
      return Boolean(trimmed) && trimmed.length <= MAX_ICON_PAYLOAD_LENGTH && SAFE_RASTER_DATA_URL_RE.test(trimmed);
    }

    function CustomImageIcon({ url }) {
      const trimmed = typeof url === 'string' ? url.trim() : '';
      if (!isSafeRasterDataUrl(trimmed)) {
        return h(GenericTerminalIcon);
      }
      return h('img', {
        src: trimmed,
        alt: '',
        width: 16,
        height: 16,
        draggable: false,
        'aria-hidden': 'true',
        style: { display: 'block', objectFit: 'contain', borderRadius: 3 },
      });
    }

    function CustomSvgIcon({ svg }) {
      const trimmed = typeof svg === 'string' ? svg.trim() : '';
      if (
        !trimmed ||
        trimmed.length > MAX_ICON_PAYLOAD_LENGTH ||
        !trimmed.startsWith('<svg') ||
        !trimmed.endsWith('</svg>')
      ) {
        return h(GenericTerminalIcon);
      }
      const withXmlns = /\bxmlns=/.test(trimmed)
        ? trimmed
        : trimmed.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
      const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(withXmlns)}`;
      return h('img', {
        src,
        alt: '',
        width: 16,
        height: 16,
        draggable: false,
        'aria-hidden': 'true',
        style: { display: 'block', objectFit: 'contain' },
      });
    }

    function DeepSeekIcon() {
      if (FishLogo) {
        return h(
          'span',
          { className: 'dsh-ext-engine-icon-native', style: { display: 'inline-flex', alignItems: 'center' } },
          h(FishLogo, { size: 16 }),
        );
      }
      return h(
        'svg',
        {
          viewBox: '0 0 50 50',
          fill: 'none',
          width: 16,
          height: 16,
          'aria-hidden': 'true',
        },
        h('path', { d: DEEPSEEK_PATH, fill: 'var(--dsw-alias-label-primary, currentColor)', fillRule: 'nonzero' }),
      );
    }

    function CodexIcon() {
      return h(
        'svg',
        {
          viewBox: '165 165 386 386',
          fill: 'none',
          width: 16,
          height: 16,
          'aria-hidden': 'true',
        },
        h('path', { d: OPENAI_BLOSSOM_PATH, fill: 'var(--dsw-alias-label-primary, currentColor)' }),
      );
    }

    function ClaudeIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 248 248',
          fill: 'none',
          width: 16,
          height: 16,
          'aria-hidden': 'true',
        },
        h('path', { d: CLAUDE_PATH, fill: '#D97757' }),
      );
    }

    function AntigravityIcon({ uid }) {
      const p = `dsh_ag_${uid}_`;
      return h(
        'svg',
        {
          viewBox: '10 13 92 92',
          fill: 'none',
          width: 16,
          height: 16,
          'aria-hidden': 'true',
        },
        h(
          'defs',
          null,
          h(
            'linearGradient',
            { id: `${p}g`, x1: 18, y1: 88, x2: 92, y2: 24, gradientUnits: 'userSpaceOnUse' },
            h('stop', { offset: '0%', stopColor: '#00B95C' }),
            h('stop', { offset: '36%', stopColor: '#FBBC04' }),
            h('stop', { offset: '66%', stopColor: '#FC413D' }),
            h('stop', { offset: '100%', stopColor: '#3186FF' }),
          ),
          h(
            'radialGradient',
            { id: `${p}r`, cx: 74, cy: 78, r: 44, gradientUnits: 'userSpaceOnUse' },
            h('stop', { offset: '0%', stopColor: '#3186FF', stopOpacity: 0.95 }),
            h('stop', { offset: '65%', stopColor: '#3186FF', stopOpacity: 0.35 }),
            h('stop', { offset: '100%', stopColor: '#3186FF', stopOpacity: 0 }),
          ),
        ),
        h('path', { d: ANTIGRAVITY_PATH, fill: `url(#${p}g)` }),
        h('path', { d: ANTIGRAVITY_PATH, fill: `url(#${p}r)` }),
      );
    }

    const bundledIcons = new Map([['codex', CodexIcon], ['claude', ClaudeIcon], ['antigravity', AntigravityIcon]]);
    function EngineGlyph({ engineKey, driver, uid }) {
      if (engineKey === 'native') return h(DeepSeekIcon);
      const iconKey = driver?.iconKey || engineKey;
      const icon = bundledIcons.get(iconKey);
      if (icon) return h(icon, { uid });
      if (isSafeRasterDataUrl(driver?.iconUrl)) return h(CustomImageIcon, { url: driver.iconUrl });
      if (driver?.iconSvg) return h(CustomSvgIcon, { svg: driver.iconSvg });
      return h(GenericTerminalIcon);
    }

    // Compatibility adapter for DSH's running-status DOM. Keep React-owned
    // children intact and fail open to the original whale on unknown layouts.
    function installRunningIconOverride(source) {
      const root = source?.closest('[data-conversation-content][data-conversation-session]');
      if (!root) return () => {};
      const doc = root.ownerDocument;
      const Observer = doc.defaultView.MutationObserver;
      const overlays = new Map();
      const style = doc.createElement('style');
      style.textContent = `
        [data-dsh-running-icon] > :not(.dsh-ext-running-glyph) { visibility: hidden !important; }
        [data-dsh-running-icon] > .dsh-ext-running-glyph {
          position: absolute; inset: 0; display: flex; align-items: center;
          justify-content: center; pointer-events: none; visibility: visible;
        }
        [data-dsh-running-icon] > .dsh-ext-running-glyph > :is(svg,img) {
          width: 100% !important; height: 100% !important;
        }
      `;
      doc.head.appendChild(style);
      const restore = (icon, overlay) => {
        overlay.remove();
        icon.removeAttribute('data-dsh-running-icon');
        overlays.delete(icon);
      };
      const sync = () => {
        observer.disconnect();
        for (const [icon, overlay] of overlays) {
          if (!root.contains(icon) || !icon.closest('[data-chat-running]') || overlay.parentNode !== icon) {
            restore(icon, overlay);
          }
        }
        for (const row of root.querySelectorAll('[data-chat-running]')) {
          // A nested conversation owns its own indicator and engine selection.
          if (row.closest('[data-conversation-content]') !== root) continue;
          const content = row.lastElementChild;
          const icon = content?.firstElementChild;
          if (!icon || icon.tagName !== 'SPAN' || icon.getAttribute('aria-hidden') !== 'true'
            || !icon.querySelector(':scope > svg[viewBox="0 0 16 16"]')
            || !icon.querySelector(':scope > span:not(.dsh-ext-running-glyph)')
            || overlays.has(icon)) continue;
          const overlay = source.cloneNode(true);
          overlay.className = 'dsh-ext-running-glyph';
          overlay.setAttribute('aria-hidden', 'true');
          // Brand SVG gradients use IDs; each copy needs its own references.
          const suffix = `_running_${++iconInstanceCounter}`;
          for (const element of overlay.querySelectorAll('[id]')) {
            const oldId = element.id;
            element.id += suffix;
            for (const target of overlay.querySelectorAll('*')) {
              for (const attr of [...target.attributes]) {
                if (attr.value.includes(`url(#${oldId})`)) {
                  target.setAttribute(attr.name, attr.value.replaceAll(`url(#${oldId})`, `url(#${element.id})`));
                }
              }
            }
          }
          icon.appendChild(overlay);
          icon.setAttribute('data-dsh-running-icon', '');
          overlays.set(icon, overlay);
        }
        // Clock text updates do not need work; observe only node insertion/removal.
        observer.observe(root, { childList: true, subtree: true });
      };
      const observer = new Observer(sync);
      sync();
      return () => {
        observer.disconnect();
        for (const [icon, overlay] of overlays) restore(icon, overlay);
        style.remove();
      };
    }

    // Reply identity comes from durable assistant events, never the live
    // model picker. Share one index per event window across both badge slots.
    function createReplyRouteReader(eventSource) {
      let previous;
      let routesByMessage = new Map();
      let routesByTurn = new Map();
      let routesBySeq = new Map();
      const ensureFresh = () => {
        const window = eventSource?.getSnapshot();
        if (window && window !== previous) {
          const change = window.change;
          const consecutive = previous && window.revision === previous.revision + 1;
          const changed = change?.kind === 'settle-assistant' ? [change.entry] : change?.entries;
          const relevant = changed?.some(entry => entry?.event?.type === 'assistant/message');
          if (!consecutive || change?.kind === 'replace' || relevant) {
            routesByMessage = new Map();
            routesByTurn = new Map();
            routesBySeq = new Map();
            for (const entry of window.entries || []) {
              const event = entry.event;
              if (event?.type !== 'assistant/message') continue;
              const message = event.data?.message;
              const source = message?.source;
              if (typeof source?.provider !== 'string' || typeof source?.model !== 'string') continue;
              if (message?.id) {
                routesByMessage.set(message.id, source);
              }
              const turnKey = event.data?.turn;
              if (typeof turnKey === 'number') {
                routesByTurn.set(turnKey, source);
              }
              if (typeof event.seq === 'number') {
                routesBySeq.set(event.seq, source);
              }
            }
          }
          previous = window;
        }
      };
      return {
        byMessage(messageId) {
          ensureFresh();
          return routesByMessage.get(messageId) || null;
        },
        byTurn(turnNumber, seq) {
          ensureFresh();
          if (typeof seq === 'number' && routesBySeq.has(seq)) {
            return routesBySeq.get(seq);
          }
          if (typeof turnNumber === 'number' && routesByTurn.has(turnNumber)) {
            return routesByTurn.get(turnNumber);
          }
          return null;
        },
      };
    }

    function messageAgentIdentity(route, drivers, groups) {
      const builtins = {
        'local-codex': { id: 'codex', displayName: 'Codex' },
        'local-claude': { id: 'claude', displayName: 'Claude Code' },
        'local-antigravity': { id: 'antigravity', displayName: 'Antigravity' },
      };
      const driver = drivers.find(item => item.providerId === route.provider) || builtins[route.provider];
      const group = groups.find(item => item.id === route.provider);
      const model = group?.models?.find(item => item.id === route.model);
      const isNative = !driver && Boolean(group);
      if (isNative) {
        return { driver: null, isNative: true, engineKey: 'native', agent: 'Harness', model: model?.name || route.model };
      }
      const engineKey = driver?.id || 'unknown';
      const agent = driver?.displayName || driver?.shortLabel || driver?.id;
      return { driver, isNative: false, engineKey, agent, model: model?.name || route.model };
    }

    function resolveReplyBadgeModel(route, driversSnapshot, groups, t) {
      if (!route) return null;
      const display = normalizeDisplaySettings(driversSnapshot?.display);
      const resolvedGroups = Array.isArray(groups) ? groups : [];
      const identity = messageAgentIdentity(route, driversSnapshot?.drivers || [], resolvedGroups);
      if (!identity.driver) {
        if (!driversSnapshot?.loaded) return null;
        if (!identity.isNative && resolvedGroups.length === 0) return null;
      }
      if (identity.isNative && !display.showNativeReplyBadge) return null;
      const translate = typeof t === 'function' ? t : fallbackTranslate;
      const agentName = identity.isNative ? translate('engine.native') : identity.agent;
      const hasKnownAgent = Boolean(identity.driver || identity.isNative);
      const label = translate(hasKnownAgent ? 'turn.agentModel' : 'turn.unknownAgent', {
        agent: agentName,
        model: identity.model,
        provider: route.provider,
      });
      return { identity, agentName, label };
    }

    // Use the conversation engine's session-local grouping and original event
    // position. A paged snapshot may include only the terminal status.
    const compactionDefinition = {
      kind: 'dsh-external-agents/compaction',
      target: 'chat',
      match(event) {
        if (event.type !== 'plugin:dsh-external-agents/compaction') return null;
        const { turn, id, status } = event.data ?? {};
        if (turn === undefined && event.data?.trigger === 'manual' && status === 'cancelled' && typeof id === 'string' && id) {
          return { id: 'manual:' + id, role: 'start' };
        }
        if (!Number.isSafeInteger(turn) || typeof id !== 'string' || !id ||
            !['running', 'completed', 'failed', 'cancelled', 'unconfirmed', 'no_change'].includes(status)) return null;
        return { id: turn + ':' + id, role: status === 'running' ? 'start' : 'update' };
      },
      start: (_, match) => match.event.data,
      update: ({ state }, match) => ({ ...state, ...match.event.data }),
      buildViewNode({ key, id, matches, state }) {
        const anchor = matches[0];
        if (!anchor) return null;
        const data = { ...(state ?? anchor.event.data) };
        const hidden = data.status === 'completed' || data.status === 'no_change';
        if (data.status === 'running' && anchor.location.turn?.status === 'closed') data.status = 'unconfirmed';
        return {
          key, id, kind: compactionDefinition.kind, target: 'chat',
          anchorSeq: anchor.event.seq, location: anchor.location, groupTree: 'turn', visibility: hidden ? 'hidden' : 'visible', data,
        };
      },
    };

    function CompactionRow({ node, t }) {
      const current = node.data;
      const parts = [];
      for (const key of ['beforeTokens', 'afterTokens', 'durationMs']) {
        const value = current[key];
        if (!Number.isSafeInteger(value) || value < 0) continue;
        parts.push(key === 'durationMs' ? value + ' ms' : t('compaction.' + key) + ' ' + value + ' tokens');
      }
      return h('div', {
        role: 'status',
        style: {
          display: 'flex', alignItems: 'center', minWidth: 0, padding: '2px 0',
          color: 'var(--dsw-alias-label-tertiary)', fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
          lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
        },
      },
      h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { flex: 'none', marginRight: 6 },
      }, h('path', { d: 'M2 2l4 4M2 6h4V2M14 14l-4-4m4 0h-4v4M2 14l4-4m-4 0h4v4M14 2l-4 4m4 0h-4V2' })),
      h('span', { style: { flex: 'none' } }, t(current.turn === undefined && current.trigger === 'manual' && current.status === 'cancelled' ? 'compaction.cancelWarning' : 'compaction.' + current.status)),
      parts.length > 0 && h('span', { 'aria-hidden': true, style: { flex: 'none', width: 2, height: 2, margin: '0 8px',
        borderRadius: 1, background: 'var(--dsw-alias-label-caption)' } }),
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, parts.join(' · ')));
    }

    function TurnAgentBadge({ turn, seq, eventSource, readRoute, driversStore, directory, t, expectedPlacement = 'turn-tail' }) {
      const turnNumber = typeof turn === 'number' ? turn : turn?.turn;
      const route = React.useSyncExternalStore(
        (listener) => eventSource ? eventSource.subscribe(listener) : () => {},
        () => readRoute.byTurn(turnNumber, seq),
      );
      const driversSnapshot = React.useSyncExternalStore(
        (listener) => driversStore.subscribe(listener),
        () => driversStore.getSnapshot(),
      );
      const models = React.useSyncExternalStore(
        (listener) => directory ? directory.subscribe(listener) : () => {},
        () => directory ? directory.getSnapshot() : EMPTY_DIRECTORY_SNAPSHOT,
      );
      const uid = React.useRef(null);
      if (uid.current === null) uid.current = `turn_${++iconInstanceCounter}`;
      React.useEffect(() => { ensureStyles(); }, []);
      const display = normalizeDisplaySettings(driversSnapshot?.display);
      if (display.replyBadgePlacement !== expectedPlacement) return null;
      const resolved = resolveReplyBadgeModel(route, driversSnapshot, models.groups || [], t);
      if (!resolved) return null;
      const { identity, agentName, label } = resolved;
      const badge = h(
        'span',
        {
          tabIndex: 0,
          className: 'dsh-ext-turn-agent',
          'aria-label': label,
          'data-dsh-message-agent': identity.engineKey,
          title: Tooltip ? undefined : label,
        },
        h('span', { className: 'dsh-ext-turn-agent-icon', 'aria-hidden': 'true' },
          h(EngineGlyph, { engineKey: identity.engineKey, driver: identity.driver, uid: uid.current })),
        agentName ? h('span', { className: 'dsh-ext-turn-agent-name' }, agentName) : null,
        agentName && identity.model ? h('span', { className: 'dsh-ext-turn-agent-sep', 'aria-hidden': 'true' }, '·') : null,
        identity.model ? h('span', { className: 'dsh-ext-turn-agent-model' }, identity.model) : null,
      );
      const content = Tooltip ? h(Tooltip, { label, side: 'top', portal: true }, badge) : badge;
      return h('div', { className: 'dsh-ext-turn-agent-row' }, content);
    }

    function TurnAgentTopBadge(props) {
      return h(TurnAgentBadge, { ...props, expectedPlacement: 'turn-tail-top' });
    }

    function MessageAgentActionBadge({ messageId, eventSource, readRoute, driversStore, directory, t }) {
      const route = React.useSyncExternalStore(
        (listener) => eventSource ? eventSource.subscribe(listener) : () => {},
        () => readRoute.byMessage(messageId),
      );
      const driversSnapshot = React.useSyncExternalStore(
        (listener) => driversStore.subscribe(listener),
        () => driversStore.getSnapshot(),
      );
      const models = React.useSyncExternalStore(
        (listener) => directory ? directory.subscribe(listener) : () => {},
        () => directory ? directory.getSnapshot() : EMPTY_DIRECTORY_SNAPSHOT,
      );
      const uid = React.useRef(null);
      if (uid.current === null) uid.current = `message_${++iconInstanceCounter}`;
      React.useEffect(() => { ensureStyles(); }, []);
      const display = normalizeDisplaySettings(driversSnapshot?.display);
      const isActionStart = display.replyBadgePlacement === 'assistant-actions-start';
      const isActionEnd = display.replyBadgePlacement === 'assistant-actions';
      if (!isActionStart && !isActionEnd) return null;
      const resolved = resolveReplyBadgeModel(route, driversSnapshot, models.groups || [], t);
      if (!resolved) return null;
      const { identity, label } = resolved;
      const badge = h('button', {
        type: 'button',
        className: 'dsh-ext-action-agent',
        'aria-label': label,
        'data-dsh-message-agent': identity.engineKey,
        'data-placement': isActionStart ? 'start' : 'end',
        title: Tooltip ? undefined : label,
      }, h(EngineGlyph, { engineKey: identity.engineKey, driver: identity.driver, uid: uid.current }));
      return Tooltip ? h(Tooltip, { label, side: 'top', portal: true }, badge) : badge;
    }

    function FallbackChevronIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 12 12',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M3 4.5 6 7.5 9 4.5' }),
      );
    }

    function fallbackTranslate(key, params) {
      const template = DICTIONARIES.en[key] || key;
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, (match, name) =>
        name in params ? String(params[name]) : match,
      );
    }

    function EngineIndicator(props) {
      const { available, directory, driversStore, load, select } = props;
      const translate = typeof props.t === 'function' ? props.t : fallbackTranslate;

      const state = React.useSyncExternalStore(
        (cb) => (directory ? directory.subscribe(cb) : () => {}),
        () => (directory ? directory.getSnapshot() : EMPTY_DIRECTORY_SNAPSHOT),
      );

      const driversSnapshot = React.useSyncExternalStore(
        (cb) => (driversStore ? driversStore.subscribe(cb) : () => {}),
        () => (driversStore ? driversStore.getSnapshot() : EMPTY_DRIVERS_SNAPSHOT),
      );
      const registeredDrivers = driversSnapshot.drivers;
      const driversLoaded = driversSnapshot.loaded;

      const [open, setOpen] = React.useState(false);
      const uidRef = React.useRef(null);
      if (uidRef.current === null) {
        iconInstanceCounter += 1;
        uidRef.current = String(iconInstanceCounter);
      }
      const lastSelectionByEngineRef = React.useRef({});
      const runningIconRef = React.useRef(null);

      React.useEffect(() => {
        ensureStyles();
      }, []);

      const driverByProvider = React.useMemo(() => {
        const map = new Map();
        for (const item of registeredDrivers) {
          if (item && typeof item.providerId === 'string') {
            map.set(item.providerId, item);
          }
        }
        return map;
      }, [registeredDrivers]);

      const currentProvider = state?.current?.provider || null;
      const currentDriver = currentProvider ? driverByProvider.get(currentProvider) || null : null;
      const currentEngine = currentProvider ? (currentDriver ? currentDriver.id : 'native') : null;

      const useEngineRunningIcon = driversSnapshot.display?.useEngineRunningIcon !== false;
      const activeProvider = React.useSyncExternalStore(
        listener => props.modelSelection?.subscribe(listener) ?? (() => {}),
        () => props.modelSelection?.getSnapshot()?.lastUsed?.provider,
      );
      const runningDriver = useEngineRunningIcon && available && driversLoaded && driverByProvider.get(activeProvider);
      React.useEffect(() => {
        if (runningDriver) return installRunningIconOverride(runningIconRef.current);
      }, [runningDriver, currentEngine]);

      React.useEffect(() => {
        if (!driversLoaded) return;
        if (state?.current?.provider && state?.current?.model) {
          const drv = driverByProvider.get(state.current.provider);
          const key = drv ? drv.id : 'native';
          lastSelectionByEngineRef.current[key] = state.current;
        }
      }, [
        driversLoaded,
        state?.current?.provider,
        state?.current?.model,
        state?.current?.reasoningEffort,
        driverByProvider,
      ]);

      const groups = Array.isArray(state.groups) ? state.groups : [];
      const busy = state.status === 'selecting';

      const labelForDriver = (drv) => {
        if (!drv) return '';
        return drv.shortLabel || drv.displayName || drv.id;
      };

      const engineLabel =
        currentEngine === 'native'
          ? translate('engine.native')
          : labelForDriver(currentDriver);

      const nativeGroups = groups.filter(
        (group) => !driverByProvider.has(group.id) && Array.isArray(group.models) && group.models.length > 0,
      );

      const buildChoices = () => {
        const items = [];
        if (nativeGroups.length > 0 || currentEngine === 'native') {
          const remembered = lastSelectionByEngineRef.current.native;
          const fallbackGroup = nativeGroups[0];
          const fallbackModel = fallbackGroup?.models?.[0];
          const targetSelection =
            remembered &&
            nativeGroups.some(
              (g) => g.id === remembered.provider && g.models.some((m) => m.id === remembered.model),
            )
              ? remembered
              : fallbackGroup && fallbackModel
                ? {
                    provider: fallbackGroup.id,
                    model: fallbackModel.id,
                    ...(fallbackModel.reasoning?.defaultEffort
                      ? { reasoningEffort: fallbackModel.reasoning.defaultEffort }
                      : {}),
                  }
                : null;
          if (targetSelection || currentEngine === 'native') {
            items.push({
              key: 'native',
              name: translate('engine.native'),
              driver: null,
              selection: targetSelection,
            });
          }
        }
        for (const drv of registeredDrivers) {
          const group = groups.find(
            (g) => g.id === drv.providerId && Array.isArray(g.models) && g.models.length > 0,
          );
          if (!group) continue;
          const key = drv.id;
          const remembered = lastSelectionByEngineRef.current[key];
          const model =
            (remembered && group.models.find((m) => m.id === remembered.model)) || group.models[0];
          if (!model) continue;
          items.push({
            key,
            name: labelForDriver(drv),
            driver: drv,
            selection: {
              provider: group.id,
              model: model.id,
              ...(remembered?.model === model.id && remembered.reasoningEffort
                ? { reasoningEffort: remembered.reasoningEffort }
                : model.reasoning?.defaultEffort
                  ? { reasoningEffort: model.reasoning.defaultEffort }
                  : {}),
            },
          });
        }
        return items;
      };

      const engineChoices = buildChoices();
      const canSwitch = Boolean(Menu) && engineChoices.length > 1 && typeof select === 'function';

      React.useEffect(() => {
        if (!canSwitch && open) {
          setOpen(false);
        }
      }, [canSwitch, open]);

      // Scope the prefix to model rows with a known native provider ID. Names can
      // be localized or shared by a native provider and an external driver.
      const nativeHeadings = driversSnapshot.registryKnown && typeof CSS !== 'undefined'
        ? nativeGroups.map(group =>
            `[data-menu-group]:has(> [role="menuitemradio"] [data-provider-id="${CSS.escape(group.id)}"][data-model-id]) > [data-menu-group-heading]::before`)
        : [];
      const headingStyle = nativeHeadings.length
        ? h('style', null, nativeHeadings.join(',\n') + ' { content: "Harness · "; }')
        : null;

      if (!available || !directory || !driversLoaded || !currentEngine) return headingStyle;

      const handleSelectById = async (id) => {
        setOpen(false);
        const item = engineChoices.find((choice) => choice.key === id);
        if (!item?.selection || item.key === currentEngine || typeof select !== 'function') return;
        if (item.driver?.id) {
          void triggerDriverModelsRefresh(item.driver.id);
        }
        try {
          await select(item.selection);
        } catch {}
      };

      const tooltipLabel = translate(canSwitch ? 'tooltip.current' : 'tooltip.currentSingle', {
        engine: engineLabel,
      });

      const buttonEl = h(
        'button',
        {
          type: 'button',
          className: 'dsh-ext-engine-trigger',
          'data-dsh-engine': currentEngine,
          'data-single': canSwitch ? undefined : 'true',
          'aria-label': translate('aria.trigger', { engine: engineLabel }),
          'aria-haspopup': canSwitch ? 'menu' : undefined,
          'aria-expanded': canSwitch ? open : undefined,
          disabled: busy,
          title: Tooltip ? undefined : tooltipLabel,
          onClick: () => {
            if (!canSwitch || busy) return;
            if (!open) {
              if (typeof load === 'function') load();
              if (driversStore) driversStore.refresh();
              void triggerDriverModelsRefresh();
            }
            setOpen(!open);
          },
        },
        h(
          'span',
          { className: 'dsh-ext-engine-icon', 'aria-hidden': 'true' },
          h(EngineGlyph, { engineKey: currentEngine, driver: currentDriver, uid: `${uidRef.current}_trigger` }),
        ),
        runningDriver ? h('span', { hidden: true, 'aria-hidden': 'true' },
          h('span', { ref: runningIconRef },
            h(EngineGlyph, { engineKey: runningDriver.id, driver: runningDriver, uid: `${uidRef.current}_active` }))) : null,
        canSwitch
          ? h(
              'span',
              { className: 'dsh-ext-engine-chevron', 'aria-hidden': 'true' },
              ChevronDownIcon ? h(ChevronDownIcon) : h(FallbackChevronIcon),
            )
          : null,
      );

      const anchorEl =
        Tooltip
          ? h(Tooltip, { label: tooltipLabel, side: 'top', portal: true, disabled: open }, buttonEl)
          : buttonEl;

      if (!canSwitch) {
        return h('div', { className: 'dsh-ext-engine-root' }, headingStyle, anchorEl);
      }

      const hasNativeChoice = engineChoices.some((item) => item.key === 'native');
      const hasExternalChoice = engineChoices.some((item) => item.key !== 'native');
      const menuItems = [];
      for (const item of engineChoices) {
        if (item.key !== 'native' && hasNativeChoice && hasExternalChoice && menuItems.length === 1) {
          menuItems.push({ type: 'separator', id: 'external-sep' });
        }
        menuItems.push({
          id: item.key,
          label: item.name,
          icon: h(
            'span',
            { className: 'dsh-ext-engine-icon', 'aria-hidden': 'true' },
            h(EngineGlyph, { engineKey: item.key, driver: item.driver, uid: `${uidRef.current}_m_${item.key}` }),
          ),
        });
      }

      return h(
        'div',
        { className: 'dsh-ext-engine-root' },
        h(Menu, {
          open,
          items: menuItems,
          selectedId: currentEngine,
          onSelect: handleSelectById,
          onClose: () => setOpen(false),
          side: 'top',
          portal: true,
          anchor: anchorEl,
        }),
        headingStyle,
      );
    }

    const MODEL_SYNC_DELAY_MS = 150;
    const MODEL_SYNC_POLL_MS = 400;
    const MODEL_SYNC_MAX_MS = 12000;

    function ModelOptionsSyncBanner(props) {
      const { available, directory, driversStore, t } = props;
      ensureStyles();
      const translate = typeof t === 'function' ? t : fallbackTranslate;
      const dirState = React.useSyncExternalStore(
        (cb) => (directory ? directory.subscribe(cb) : () => {}),
        () => (directory ? directory.getSnapshot() : EMPTY_DIRECTORY_SNAPSHOT),
      );
      const driversState = React.useSyncExternalStore(
        (cb) => (driversStore ? driversStore.subscribe(cb) : () => {}),
        () => (driversStore ? driversStore.getSnapshot() : EMPTY_DRIVERS_SNAPSHOT),
      );
      const [syncing, setSyncing] = React.useState(false);
      const [visible, setVisible] = React.useState(false);
      const stopTimersRef = React.useRef(() => {});

      React.useEffect(() => {
        if (!available) return;
        let cancelled = false;
        let showTimer = null;
        let pollTimer = null;
        let maxTimer = null;

        const stopTimers = () => {
          if (showTimer) { clearTimeout(showTimer); showTimer = null; }
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
        };
        stopTimersRef.current = stopTimers;

        const finish = () => {
          stopTimers();
          if (!cancelled) {
            setSyncing(false);
            setVisible(false);
          }
        };

        const currentProvider = dirState?.current?.provider;
        const drivers = Array.isArray(driversState?.drivers) ? driversState.drivers : [];
        const matchedDriver = currentProvider
          ? drivers.find((d) => d && d.providerId === currentProvider)
          : null;
        const targetDriverId = matchedDriver?.id;

        void triggerDriverModelsRefresh(targetDriverId).then((result) => {
          if (cancelled) return;
          const active = Boolean(result?.refreshing);
          if (!active) {
            finish();
            return;
          }
          setSyncing(true);
          showTimer = setTimeout(() => {
            if (!cancelled) setVisible(true);
          }, MODEL_SYNC_DELAY_MS);
          maxTimer = setTimeout(finish, MODEL_SYNC_MAX_MS);
          if (driversStore && typeof driversStore.refresh === 'function') {
            void driversStore.refresh();
            pollTimer = setInterval(() => {
              if (cancelled) return;
              void driversStore.refresh().then((snap) => {
                if (cancelled) return;
                const stillRefreshing = targetDriverId
                  ? Boolean(snap?.drivers?.find((d) => d?.id === targetDriverId)?.refreshing)
                  : Boolean(snap?.refreshing);
                if (!stillRefreshing) finish();
              });
            }, MODEL_SYNC_POLL_MS);
          }
        });

        return () => {
          cancelled = true;
          stopTimers();
          stopTimersRef.current = () => {};
        };
      }, [available]);

      const driversSnapshotRef = React.useRef(driversState);
      React.useEffect(() => {
        const prev = driversSnapshotRef.current;
        driversSnapshotRef.current = driversState;
        if (!syncing) return;
        // Only react to fresh snapshots arriving after syncing began so a stale
        // pre-refresh snapshot (refreshing: false) cannot prematurely hide the banner.
        if (prev === driversState) return;
        const currentProvider = dirState?.current?.provider;
        const drivers = Array.isArray(driversState?.drivers) ? driversState.drivers : [];
        const matchedDriver = currentProvider
          ? drivers.find((d) => d && d.providerId === currentProvider)
          : null;
        const stillRefreshing = matchedDriver
          ? Boolean(matchedDriver.refreshing)
          : Boolean(driversState?.refreshing);
        if (driversState?.loaded && !stillRefreshing) {
          stopTimersRef.current();
          setSyncing(false);
          setVisible(false);
        }
      }, [syncing, driversState, dirState?.current?.provider]);

      if (!available || !syncing || !visible) return null;

      return h(
        'div',
        {
          className: 'dsh-ext-model-sync',
          'data-dsh-model-sync': 'true',
          'aria-live': 'polite',
        },
        h('span', { className: 'dsh-ext-model-sync-spinner', 'aria-hidden': 'true' }),
        h('span', null, translate('models.syncing')),
      );
    }

    function ExternalAgentsNavIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 32 32',
        fill: 'currentColor', 'aria-hidden': true,
      },
        h('path', { d: 'M12 3.4A13.2 13.2 0 0 0 3.3 21M7.1 26.1a13.2 13.2 0 0 0 17.8 0M28.7 21A13.2 13.2 0 0 0 20 3.4',
          stroke: 'currentColor', strokeOpacity: 0.5, strokeWidth: 1.25, fill: 'none' }),
        h('path', { d: DEEPSEEK_PATH, transform: 'translate(5.5 5.5) scale(.42)' }),
        h('circle', { cx: 16, cy: 2.8, r: 2 }),
        h('circle', { cx: 4.6, cy: 23.8, r: 2 }),
        h('circle', { cx: 27.4, cy: 23.8, r: 2 }),
      );
    }

    function ExternalAgentProviderCard(props) {
      const { driver, driversStore, bridgeCatalogStore, t, uid, onCloseSettings } = props;
      const [expanded, setExpanded] = React.useState(false);
      const [binaryPathDraft, setBinaryPathDraft] = React.useState(driver.configuredBinaryPath || '');
      const [exposeDraft, setExposeDraft] = React.useState(Boolean(driver.exposeUnavailable));
      const [selectedPresetId, setSelectedPresetId] = React.useState('');
      const [bridgeDraftsByPreset, setBridgeDraftsByPreset] = React.useState(() =>
        normalizePresetBridgeDraftsMap(driver.bridgeDefaults),
      );
      const [resetPresetIds, setResetPresetIds] = React.useState(() => ({}));
      const [saving, setSaving] = React.useState(false);
      const [toggling, setToggling] = React.useState(false);
      const [refreshingLocal, setRefreshingLocal] = React.useState(false);
      const [feedback, setFeedback] = React.useState(null);
      const bridgeCatalog = React.useSyncExternalStore(
        (cb) => (bridgeCatalogStore ? bridgeCatalogStore.subscribe(cb) : () => {}),
        () => (bridgeCatalogStore ? bridgeCatalogStore.getSnapshot() : EMPTY_BRIDGE_CATALOG),
      );

      const defaultPresetId = bridgeCatalog.defaultPresetId || 'standard';
      const activePresetId = selectedPresetId || defaultPresetId;
      const activePresetCatalog = bridgeCatalog.byPreset?.[activePresetId];
      const catalogFailed = activePresetCatalog?.error || (!bridgeCatalog.loaded && bridgeCatalog.error);

      React.useEffect(() => {
        if (!selectedPresetId && bridgeCatalog.loaded && bridgeCatalog.defaultPresetId) {
          setSelectedPresetId(bridgeCatalog.defaultPresetId);
        }
      }, [selectedPresetId, bridgeCatalog.loaded, bridgeCatalog.defaultPresetId]);

      React.useEffect(() => {
        if (!expanded || !bridgeCatalogStore || catalogFailed) return;
        if (!bridgeCatalog.loaded) {
          if (!bridgeCatalog.loading) void bridgeCatalogStore.refresh(selectedPresetId || undefined);
          return;
        }
        if (!activePresetCatalog?.loaded && !activePresetCatalog?.loading) {
          void bridgeCatalogStore.refresh(activePresetId);
        }
      }, [
        expanded,
        bridgeCatalogStore,
        bridgeCatalog.loaded,
        bridgeCatalog.loading,
        selectedPresetId,
        activePresetId,
        activePresetCatalog?.loaded,
        activePresetCatalog?.loading,
        catalogFailed,
      ]);

      const globalClassDefaults = React.useMemo(
        () => ({
          mcp: bridgeCatalog.globalBridgeMcp !== false,
          skills: bridgeCatalog.globalBridgeSkills !== false,
        }),
        [bridgeCatalog.globalBridgeMcp, bridgeCatalog.globalBridgeSkills],
      );
      const driverBridgeKey = bridgeDefaultsSignature(driver.bridgeDefaults);
      const driverExplicitClassKey = JSON.stringify(driver.bridgeExplicitClassOverrides || null);
      React.useEffect(() => {
        setBinaryPathDraft(driver.configuredBinaryPath || '');
        setExposeDraft(Boolean(driver.exposeUnavailable));
        setBridgeDraftsByPreset(
          normalizePresetBridgeDraftsMap(
            driver.bridgeDefaults,
            globalClassDefaults,
            driver.bridgeExplicitClassOverrides,
          ),
        );
        setResetPresetIds({});
      }, [
        driver.id,
        driver.configuredBinaryPath,
        driver.exposeUnavailable,
        driverBridgeKey,
        driverExplicitClassKey,
        globalClassDefaults.mcp,
        globalClassDefaults.skills,
      ]);

      const enabled = driver.enabled !== false;
      const statusKind = !enabled
        ? 'disabled'
        : driver.available
          ? 'ready'
          : 'unavailable';
      const statusText = !enabled
        ? t('settings.status.disabled')
        : driver.refreshing
          ? t('settings.status.refreshing')
          : driver.available
            ? t('settings.status.ready')
            : t('settings.status.unavailable');

      const inheritedDrafts = resolvePresetBaseBridgeDrafts(
        driver.bridgeDefaults, null, globalClassDefaults, driver.bridgeExplicitClassOverrides,
      );
      const activeBridgeDrafts =
        bridgeDraftsByPreset[activePresetId] ||
        resolvePresetBaseBridgeDrafts(
          driver.bridgeDefaults,
          activePresetId,
          globalClassDefaults,
          driver.bridgeExplicitClassOverrides,
        );
      const activeHasSavedPresetOverride = Boolean(
        driver.bridgeDefaults?.byPreset?.[activePresetId] ||
        driver.bridgeExplicitClassOverrides?.byPreset?.[activePresetId],
      );
      const canResetBridge =
        (!resetPresetIds[activePresetId] && activeHasSavedPresetOverride) ||
        !bridgeDraftsEqual(activeBridgeDrafts, inheritedDrafts);
      const handleResetBridgePreset = () => {
        if (saving || toggling || !canResetBridge) return;
        if (activeHasSavedPresetOverride) {
          setBridgeDraftsByPreset((prev) => ({
            ...prev,
            [activePresetId]: inheritedDrafts,
          }));
          setResetPresetIds((prev) => ({ ...prev, [activePresetId]: true }));
        } else {
          setBridgeDraftsByPreset((prev) => {
            if (!(activePresetId in prev)) return prev;
            const next = { ...prev };
            delete next[activePresetId];
            return next;
          });
          setResetPresetIds((prev) => {
            if (!prev[activePresetId]) return prev;
            const next = { ...prev };
            delete next[activePresetId];
            return next;
          });
        }
        setFeedback(null);
      };

      const setActiveBridgeDrafts = (updater) => {
        setBridgeDraftsByPreset((prev) => {
          const current =
            prev[activePresetId] ||
            resolvePresetBaseBridgeDrafts(
              driver.bridgeDefaults,
              activePresetId,
              globalClassDefaults,
              driver.bridgeExplicitClassOverrides,
            );
          const next = typeof updater === 'function' ? updater(current) : updater;
          return { ...prev, [activePresetId]: normalizeBridgeDrafts(next) };
        });
      };

      const modifiedPresetIds = [];
      for (const [presetId, draft] of Object.entries(bridgeDraftsByPreset)) {
        if (resetPresetIds[presetId]) continue;
        const base = resolvePresetBaseBridgeDrafts(
          driver.bridgeDefaults,
          presetId,
          globalClassDefaults,
          driver.bridgeExplicitClassOverrides,
        );
        if (!bridgeDraftsEqual(draft, base)) modifiedPresetIds.push(presetId);
      }
      const pendingResetPresetIds = Object.keys(resetPresetIds).filter((presetId) => resetPresetIds[presetId]);

      const bridgeDirty = modifiedPresetIds.length > 0 || pendingResetPresetIds.length > 0;
      const dirty =
        binaryPathDraft.trim() !== (driver.configuredBinaryPath || '') ||
        exposeDraft !== Boolean(driver.exposeUnavailable) ||
        bridgeDirty;

      const handleToggleEnabled = async () => {
        if (toggling || saving) return;
        setToggling(true);
        setFeedback(null);
        try {
          await updateDriverConfigRequest(driver.id, { enabled: !enabled });
          if (driversStore) await driversStore.refresh();
        } catch (err) {
          setFeedback({
            kind: 'err',
            text: t('settings.saveFailed', { reason: err instanceof Error ? err.message : String(err) }),
          });
        } finally {
          setToggling(false);
        }
      };

      const handleSave = async () => {
        if (saving || toggling) return;
        setSaving(true);
        setFeedback(null);
        try {
          const patch = {
            exposeUnavailable: exposeDraft,
          };
          if (modifiedPresetIds.length > 0 || pendingResetPresetIds.length > 0) {
            const bridgeByPreset = {};
            for (const presetId of pendingResetPresetIds) {
              const draft = bridgeDraftsByPreset[presetId];
              const sparseDiff = draft ? diffBridgeDrafts(draft, inheritedDrafts) : {};
              if (Object.keys(sparseDiff).length === 0) {
                bridgeByPreset[presetId] = null;
              } else {
                const entry = { ...sparseDiff };
                for (const key of ALL_BRIDGE_KEYS) {
                  if (!(key in entry)) entry[key] = null;
                }
                bridgeByPreset[presetId] = entry;
              }
            }
            for (const presetId of modifiedPresetIds) {
              const draft = bridgeDraftsByPreset[presetId];
              if (!draft) continue;
              const base = resolvePresetBaseBridgeDrafts(
                driver.bridgeDefaults,
                presetId,
                globalClassDefaults,
                driver.bridgeExplicitClassOverrides,
              );
              const sparseDiff = diffBridgeDrafts(draft, base);
              if (Object.keys(sparseDiff).length > 0) {
                bridgeByPreset[presetId] = sparseDiff;
              }
            }
            if (Object.keys(bridgeByPreset).length > 0) {
              patch.bridgeByPreset = bridgeByPreset;
            }
          }
          if (driver.supportsBinaryPathOverride) {
            patch.binaryPath = binaryPathDraft.trim();
          }
          await updateDriverConfigRequest(driver.id, patch);
          setResetPresetIds({});
          if (driversStore) await driversStore.refresh();
          setFeedback({ kind: 'ok', text: t('settings.saved') });
        } catch (err) {
          setFeedback({
            kind: 'err',
            text: t('settings.saveFailed', { reason: err instanceof Error ? err.message : String(err) }),
          });
        } finally {
          setSaving(false);
        }
      };

      const handleReset = async () => {
        if (saving || toggling) return;
        setSaving(true);
        setFeedback(null);
        try {
          await updateDriverConfigRequest(driver.id, { reset: true });
          setBridgeDraftsByPreset({});
          setResetPresetIds({});
          if (driversStore) await driversStore.refresh();
          setFeedback({ kind: 'ok', text: t('settings.saved') });
        } catch (err) {
          setFeedback({
            kind: 'err',
            text: t('settings.saveFailed', { reason: err instanceof Error ? err.message : String(err) }),
          });
        } finally {
          setSaving(false);
        }
      };

      const handleRefreshDriver = async () => {
        if (refreshingLocal) return;
        setRefreshingLocal(true);
        setFeedback(null);
        try {
          await triggerDriverModelsRefresh(driver.id, { force: true });
          if (driversStore) await driversStore.refresh();
        } finally {
          setRefreshingLocal(false);
        }
      };

      const handleOpenSessionImport = () => {
        if (!driver.sessionImportSourceId) return;
        let handled = false;
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          const EventCtor = typeof window.CustomEvent === 'function' ? window.CustomEvent : null;
          if (EventCtor) {
            const ev = new EventCtor(OPEN_SESSION_IMPORT_EVENT, {
              cancelable: true,
              detail: {
                sourceId: driver.sessionImportSourceId,
                driverId: driver.id,
                providerId: driver.providerId,
              },
            });
            window.dispatchEvent(ev);
            handled = Boolean(ev.defaultPrevented);
          }
        }
        if (handled && typeof onCloseSettings === 'function') {
          try { onCloseSettings(); } catch {}
        }
      };

      const capLabels = [];
      const caps = driver.capabilities || {};
      if (caps.resume) capLabels.push(t('settings.cap.resume'));
      if (caps.steer) capLabels.push(t('settings.cap.steer'));
      if (caps.mcpServers) capLabels.push(t('settings.cap.mcp'));
      if (caps.reasoningEffort) capLabels.push(t('settings.cap.reasoning'));
      if (Array.isArray(caps.inputModalities) && caps.inputModalities.includes('image')) {
        capLabels.push(t('settings.cap.vision'));
      }

      const models = Array.isArray(driver.models) ? driver.models : [];
      const modelsCountText = t('settings.modelsCount', { count: models.length });

      return h(
        'li',
        {
          className: 'dsh-ext-settings-card',
          'data-dsh-external-provider': driver.id,
          'data-drop': props.dropPosition,
          'data-disabled': enabled ? undefined : 'true',
        },
        h(
          'div',
          { className: 'dsh-ext-settings-row' },
          h(
            'div',
            { className: 'dsh-ext-settings-identity', draggable: !props.reordering,
              onDragStart: event => props.onDragStart(event, driver.id), onDragEnd: props.onDragEnd },
            h('button', {
              type: 'button', className: 'dsh-ext-settings-grip', 'aria-disabled': props.reordering,
              'aria-label': t('settings.reorder', { name: driver.displayName }), title: t('settings.reorder', { name: driver.displayName }),
              onKeyDown: event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                props.onStep(driver.id, event.key === 'ArrowUp' ? -1 : 1);
              },
            }, '⠿'),
            h(
              'span',
              { className: 'dsh-ext-settings-glyph', 'aria-hidden': 'true' },
              h(EngineGlyph, { engineKey: driver.id, driver, uid: `${uid}_${driver.id}` }),
            ),
            h(
              'div',
              { className: 'dsh-ext-settings-nameblock' },
              h(
                'div',
                { className: 'dsh-ext-settings-nameline' },
                h('span', { className: 'dsh-ext-settings-name' }, driver.displayName || driver.id),
                h('span', { className: 'dsh-ext-settings-dot', 'data-state': statusKind, 'aria-hidden': 'true' }),
                h(
                  'span',
                  { className: 'dsh-ext-settings-tag' },
                  driver.refreshing ? h('span', { className: 'dsh-ext-model-sync-spinner', 'aria-hidden': 'true' }) : null,
                  statusText,
                ),
                enabled && driver.available
                  ? h('span', { className: 'dsh-ext-settings-tag' }, modelsCountText)
                  : null,
              ),
              h(
                'div',
                { className: 'dsh-ext-settings-sub', title: driver.binaryPath || undefined },
                driver.binaryPath || t('settings.detectedPathNone'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'dsh-ext-settings-actions' },
            driver.sessionImportSourceId
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-ext-settings-btn',
                    'data-dsh-external-import': driver.sessionImportSourceId,
                    onClick: handleOpenSessionImport,
                  },
                  t('settings.importSessions'),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ext-settings-btn',
                disabled: !enabled || !driver.available || Boolean(driver.refreshing) || refreshingLocal,
                onClick: handleRefreshDriver,
              },
              driver.refreshing || refreshingLocal ? t('settings.refreshing') : t('settings.refresh'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ext-settings-btn',
                'aria-expanded': expanded,
                onClick: () => setExpanded((prev) => !prev),
              },
              expanded ? t('settings.collapse') : t('settings.configure'),
            ),
            h(
              'button',
              {
                type: 'button',
                role: 'switch',
                className: 'dsh-ext-settings-switch',
                'aria-checked': enabled,
                'aria-label': t('settings.toggle.aria', { name: driver.displayName || driver.id }),
                disabled: toggling || saving,
                onClick: handleToggleEnabled,
              },
              h('span', { className: 'dsh-ext-settings-switch-thumb', 'aria-hidden': 'true' }),
            ),
          ),
        ),
        !expanded && feedback?.kind === 'err'
          ? h(
              'div',
              {
                className: 'dsh-ext-settings-feedback',
                'data-kind': 'err',
                role: 'status',
                'aria-live': 'polite',
              },
              feedback.text,
            )
          : null,
        expanded
          ? h(
              'div',
              { className: 'dsh-ext-settings-editor' },
              h(
                'div',
                { className: 'dsh-ext-settings-meta' },
                h('span', { className: 'dsh-ext-settings-meta-key' }, t('settings.providerId')),
                h('span', { className: 'dsh-ext-settings-meta-val' }, driver.providerId),
                h('span', { className: 'dsh-ext-settings-meta-key' }, t('settings.detectedPath')),
                h('span', { className: 'dsh-ext-settings-meta-val' }, driver.binaryPath || t('settings.detectedPathNone')),
                capLabels.length > 0
                  ? h(
                      React.Fragment,
                      null,
                      h('span', { className: 'dsh-ext-settings-meta-key' }, t('settings.capabilities')),
                      h(
                        'div',
                        { className: 'dsh-ext-settings-caps' },
                        capLabels.map((label) => h('span', { key: label, className: 'dsh-ext-settings-tag' }, label)),
                      ),
                    )
                  : null,
                models.length > 0
                  ? h(
                      React.Fragment,
                      null,
                      h('span', { className: 'dsh-ext-settings-meta-key' }, t('settings.modelsPreview')),
                      h(
                        'div',
                        { className: 'dsh-ext-settings-caps' },
                        models.slice(0, 8).map((id) => h('span', { key: id, className: 'dsh-ext-settings-tag' }, id)),
                        models.length > 8
                          ? h('span', { className: 'dsh-ext-settings-tag' }, `+${models.length - 8}`)
                          : null,
                      ),
                    )
                  : null,
              ),
              driver.supportsBinaryPathOverride
                ? h(
                    'div',
                    { className: 'dsh-ext-settings-field' },
                    h('label', { className: 'dsh-ext-settings-label', htmlFor: `dsh-ext-bin-${driver.id}` }, t('settings.binaryPath.label')),
                    h('input', {
                      id: `dsh-ext-bin-${driver.id}`,
                      type: 'text',
                      className: 'dsh-ext-settings-input',
                      value: binaryPathDraft,
                      placeholder: t('settings.binaryPath.placeholder'),
                      onChange: (event) => {
                        setBinaryPathDraft(event.target.value);
                        setFeedback(null);
                      },
                    }),
                    h('p', { className: 'dsh-ext-settings-hint' }, t('settings.binaryPath.hint')),
                  )
                : null,
              h(
                'div',
                { className: 'dsh-ext-settings-checkrow' },
                h(
                  'div',
                  { className: 'dsh-ext-settings-field' },
                  h('span', { className: 'dsh-ext-settings-label' }, t('settings.exposeUnavailable.label')),
                  h('p', { className: 'dsh-ext-settings-hint' }, t('settings.exposeUnavailable.hint')),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    className: 'dsh-ext-settings-switch',
                    'aria-checked': exposeDraft,
                    'aria-label': t('settings.exposeUnavailable.label'),
                    onClick: () => {
                      setExposeDraft((prev) => !prev);
                      setFeedback(null);
                    },
                  },
                  h('span', { className: 'dsh-ext-settings-switch-thumb', 'aria-hidden': 'true' }),
                ),
              ),
              catalogFailed && h('button', {
                type: 'button', disabled: activePresetCatalog?.loading || bridgeCatalog.loading,
                onClick: () => bridgeCatalogStore.refresh(selectedPresetId || undefined),
              }, t('settings.retryCatalog')),
              h(ProviderBridgeDefaultsEditor, {
                driver,
                catalog: activePresetCatalog || bridgeCatalog,
                presets: bridgeCatalog.presets,
                selectedPresetId: activePresetId,
                onSelectPreset: (nextPresetId) => {
                  setSelectedPresetId(nextPresetId);
                  if (bridgeCatalogStore && !bridgeCatalog.byPreset?.[nextPresetId]?.loaded) {
                    void bridgeCatalogStore.refresh(nextPresetId);
                  }
                },
                drafts: activeBridgeDrafts,
                setDrafts: setActiveBridgeDrafts,
                canResetPreset: !saving && !toggling && canResetBridge,
                onResetPreset: handleResetBridgePreset,
                onDirty: () => setFeedback(null),
                t,
              }),
              h(
                'div',
                { className: 'dsh-ext-settings-footer' },
                h(
                  'span',
                  {
                    className: 'dsh-ext-settings-feedback',
                    'data-kind': feedback?.kind,
                    role: 'status',
                    'aria-live': 'polite',
                  },
                  feedback?.text || '',
                ),
                h(
                  'div',
                  { className: 'dsh-ext-settings-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ext-settings-btn',
                      disabled:
                        saving ||
                        toggling ||
                        (typeof driver.hasOverride === 'boolean'
                          ? !driver.hasOverride
                          : !driver.configuredBinaryPath && !driver.exposeUnavailable),
                      onClick: handleReset,
                    },
                    t('settings.reset'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ext-settings-btn dsh-ext-settings-btn-primary',
                      disabled: saving || toggling || !dirty,
                      onClick: handleSave,
                    },
                    saving ? t('settings.saving') : t('settings.save'),
                  ),
                ),
              ),
            )
          : null,
      );
    }

    function ExternalLinkIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 12 12',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M7 2h3v3' }),
        h('path', { d: 'M10 2 5.5 6.5' }),
        h('path', { d: 'M9 6.8V9.5a.8.8 0 0 1-.8.8H2.5a.8.8 0 0 1-.8-.8V3.8A.8.8 0 0 1 2.5 3h2.7' }),
      );
    }

    function ExternalAgentsSettingsSection(props) {
      const { driversStore, bridgeCatalogStore, close } = props;
      const translate = typeof props.t === 'function' ? props.t : fallbackTranslate;
      const [refreshingAll, setRefreshingAll] = React.useState(false);
      const driversSnapshot = React.useSyncExternalStore(
        (cb) => (driversStore ? driversStore.subscribe(cb) : () => {}),
        () => (driversStore ? driversStore.getSnapshot() : EMPTY_DRIVERS_SNAPSHOT),
      );
      const uidRef = React.useRef(null);
      if (uidRef.current === null) {
        iconInstanceCounter += 1;
        uidRef.current = `settings_${iconInstanceCounter}`;
      }

      React.useEffect(() => {
        ensureStyles();
        if (driversStore) void driversStore.refresh();
      }, [driversStore]);

      const drivers = Array.isArray(driversSnapshot.drivers) ? driversSnapshot.drivers : [];
      const listRef = React.useRef(null);
      const dragCleanup = React.useRef(null);
      React.useEffect(() => () => dragCleanup.current?.(), []);
      const [drop, setDrop] = React.useState(null);
      const [reordering, setReordering] = React.useState(false);
      const [reorderError, setReorderError] = React.useState('');
      const [savingDisplay, setSavingDisplay] = React.useState(false);
      const [displayError, setDisplayError] = React.useState('');
      const displaySettings = normalizeDisplaySettings(driversSnapshot.display);
      const handoffSettings = normalizeHandoffSettings(driversSnapshot.handoff);
      const [handoffInput, setHandoffInput] = React.useState(String(handoffSettings.maxTokens));
      const [savingHandoff, setSavingHandoff] = React.useState(false);
      const [handoffFeedback, setHandoffFeedback] = React.useState(null);
      React.useEffect(() => {
        setHandoffInput(String(handoffSettings.maxTokens));
      }, [handoffSettings.maxTokens]);

      const saveHandoffBudget = async (nextRaw) => {
        if (savingHandoff) return;
        const parsed = Number(nextRaw);
        if (!Number.isInteger(parsed) || parsed < MIN_HANDOFF_TOKENS || parsed > MAX_HANDOFF_TOKENS) {
          setHandoffFeedback({ kind: 'err', text: translate('settings.handoff.invalid') });
          return;
        }
        setSavingHandoff(true);
        setHandoffFeedback(null);
        try {
          const payload = await updateHandoffSettingsRequest({ maxTokens: parsed });
          if (payload?.handoff && typeof driversStore?.setHandoff === 'function') {
            driversStore.setHandoff(payload.handoff);
          } else if (driversStore) {
            await driversStore.refresh();
          }
          setHandoffFeedback({ kind: 'ok', text: translate('settings.saved') });
        } catch (error) {
          setHandoffFeedback({ kind: 'err', text: translate('settings.saveFailed', { reason: error.message }) });
        } finally {
          setSavingHandoff(false);
        }
      };

      const saveDisplayPatch = async (patch) => {
        if (savingDisplay) return;
        setSavingDisplay(true);
        setDisplayError('');
        try {
          const payload = await updateDisplaySettingsRequest(patch);
          if (payload?.display && typeof driversStore?.setDisplay === 'function') {
            driversStore.setDisplay(payload.display);
          } else if (driversStore) {
            await driversStore.refresh();
          }
        } catch (error) {
          setDisplayError(translate('settings.saveFailed', { reason: error.message }));
        } finally {
          setSavingDisplay(false);
        }
      };

      const move = async (id, targetId, position) => {
        if (reordering || !targetId || id === targetId) return;
        setReordering(true);
        setReorderError('');
        try {
          await updateDriverConfigRequest(id, { move: { targetId, position } });
          await driversStore.refresh();
        } catch (error) {
          setReorderError(translate('settings.saveFailed', { reason: error.message }));
        } finally {
          setReordering(false);
        }
      };
      const startDrag = (event, sourceId) => {
        const list = listRef.current;
        const doc = list.ownerDocument;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', sourceId);
        event.dataTransfer.setDragImage(event.currentTarget.closest('li'), 20, 20);

        // Resolve the same insertion boundary for both the indicator and drop,
        // including the gaps, side margins, and space beyond the first/last card.
        const destination = y => {
          const cards = Array.from(list.children);
          const before = cards.find(card => {
            const rect = card.getBoundingClientRect();
            return y < rect.top + rect.height / 2;
          });
          const card = before || cards.at(-1);
          if (!card || card.dataset.dshExternalProvider === sourceId ||
              (before && before.previousElementSibling?.dataset.dshExternalProvider === sourceId)) return null;
          return { id: card.dataset.dshExternalProvider, position: before ? 'before' : 'after' };
        };
        const over = e => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const next = destination(e.clientY);
          setDrop(prev => prev?.id === next?.id && prev?.position === next?.position ? prev : next);
        };
        const finish = e => {
          e.preventDefault();
          const next = destination(e.clientY);
          endDrag();
          if (next) void move(sourceId, next.id, next.position);
        };
        const leave = e => { if (!e.relatedTarget) setDrop(null); };
        doc.addEventListener('dragover', over, true);
        doc.addEventListener('drop', finish, true);
        doc.addEventListener('dragleave', leave, true);
        dragCleanup.current = () => {
          doc.removeEventListener('dragover', over, true);
          doc.removeEventListener('drop', finish, true);
          doc.removeEventListener('dragleave', leave, true);
        };
      };
      const endDrag = () => {
        dragCleanup.current?.();
        dragCleanup.current = null;
        setDrop(null);
      };
      const anyRefreshing = Boolean(driversSnapshot.refreshing);
      const anyRefreshable = drivers.some((d) => d && d.enabled !== false && d.available);

      const handleRefreshAll = async () => {
        if (refreshingAll) return;
        setRefreshingAll(true);
        try {
          await triggerDriverModelsRefresh(undefined, { force: true });
          if (driversStore) await driversStore.refresh();
        } finally {
          setRefreshingAll(false);
        }
      };

      return h(
        'section',
        { className: 'dsh-ext-settings', 'data-dsh-external-agents-settings': 'true' },
        h(
          'div',
          { className: 'dsh-ext-settings-head' },
          h(
            'div',
            { className: 'dsh-ext-settings-heading' },
            h('h2', { className: 'dsh-ext-settings-title' }, translate('settings.title')),
            h('p', { className: 'dsh-ext-settings-intro' }, translate('settings.intro')),
          ),
          h(
            'div',
            { className: 'dsh-ext-settings-head-actions' },
            h(
              'a',
              {
                className: 'dsh-ext-settings-link',
                href: BUILD_DRIVER_DOC_URL,
                target: '_blank',
                rel: 'noopener noreferrer',
                'data-dsh-external-agents-guide': 'true',
              },
              translate('settings.connectMore'),
              h(ExternalLinkIcon),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-ext-settings-btn',
                disabled: !anyRefreshable || anyRefreshing || refreshingAll,
                onClick: handleRefreshAll,
              },
              anyRefreshing || refreshingAll ? translate('settings.refreshing') : translate('settings.refreshAll'),
            ),
          ),
        ),
        reorderError ? h('p', { role: 'alert' }, reorderError) : null,
        h(
          'div',
          { className: 'dsh-ext-settings-prefs' },
          h(
            'div',
            { className: 'dsh-ext-settings-prefs-bar' },
            h('h3', { className: 'dsh-ext-settings-prefs-title' }, translate('settings.runningIcon')),
            h(
              'button',
              {
                type: 'button',
                role: 'switch',
                className: 'dsh-ext-settings-switch',
                'data-dsh-running-icon-toggle': 'true',
                'aria-checked': displaySettings.useEngineRunningIcon,
                'aria-label': translate('settings.runningIcon'),
                disabled: savingDisplay,
                onClick: () => void saveDisplayPatch({ useEngineRunningIcon: !displaySettings.useEngineRunningIcon }),
              },
              h('span', { className: 'dsh-ext-settings-switch-thumb', 'aria-hidden': 'true' }),
            ),
          ),
        ),
        h(
          'div',
          { className: 'dsh-ext-settings-prefs', 'data-dsh-external-agents-reply-badge-settings': 'true' },
          h(
            'div',
            { className: 'dsh-ext-settings-prefs-bar' },
            h('h3', { className: 'dsh-ext-settings-prefs-title' }, translate('settings.replyBadge.title')),
            h(
              'div',
              { className: 'dsh-ext-settings-prefs-controls' },
              h(
                'select',
                {
                  id: `${uidRef.current}_placement`,
                  className: 'dsh-ext-settings-select',
                  'aria-label': translate('settings.replyBadge.placement.label'),
                  'data-dsh-reply-badge-placement': 'true',
                  value: displaySettings.replyBadgePlacement,
                  disabled: savingDisplay,
                  onChange: (event) => void saveDisplayPatch({ replyBadgePlacement: event.target.value }),
                },
                h('option', { value: 'turn-tail-top' }, translate('settings.replyBadge.placement.turnTailTop')),
                h('option', { value: 'turn-tail' }, translate('settings.replyBadge.placement.turnTail')),
                h('option', { value: 'assistant-actions-start' }, translate('settings.replyBadge.placement.assistantActionsStart')),
                h('option', { value: 'assistant-actions' }, translate('settings.replyBadge.placement.assistantActions')),
                h('option', { value: 'hidden' }, translate('settings.replyBadge.placement.hidden')),
              ),
              h(
                'span',
                {
                  className: 'dsh-ext-settings-inline-toggle',
                  'data-disabled': displaySettings.replyBadgePlacement === 'hidden' ? 'true' : undefined,
                },
                h('span', null, translate('settings.replyBadge.showNative.label')),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    className: 'dsh-ext-settings-switch',
                    'data-dsh-reply-badge-show-native': 'true',
                    'aria-checked': displaySettings.showNativeReplyBadge,
                    'aria-label': translate('settings.replyBadge.showNative.label'),
                    disabled: savingDisplay || displaySettings.replyBadgePlacement === 'hidden',
                    onClick: () => void saveDisplayPatch({ showNativeReplyBadge: !displaySettings.showNativeReplyBadge }),
                  },
                  h('span', { className: 'dsh-ext-settings-switch-thumb', 'aria-hidden': 'true' }),
                ),
              ),
            ),
          ),
          h(
            'div',
            { className: 'dsh-ext-settings-preview-grid', 'data-dsh-reply-badge-preview': displaySettings.replyBadgePlacement },
            [
              {
                key: 'external',
                caption: translate('settings.replyBadge.preview.external'),
                engineKey: 'codex',
                agent: 'Codex',
                model: 'GPT-5.4',
                time: '11:02',
                visible: displaySettings.replyBadgePlacement !== 'hidden',
              },
              {
                key: 'native',
                caption: translate('settings.replyBadge.preview.native'),
                engineKey: 'native',
                agent: translate('engine.native'),
                model: 'DeepSeek V3',
                time: '11:05',
                visible: displaySettings.replyBadgePlacement !== 'hidden' && displaySettings.showNativeReplyBadge,
              },
            ].map((sample) =>
              h(
                'div',
                { key: sample.key, className: 'dsh-ext-settings-preview-card', 'data-preview-kind': sample.key },
                h('span', { className: 'dsh-ext-settings-preview-caption' }, sample.caption),
                h(
                  'div',
                  { className: 'dsh-ext-settings-preview-lines', 'aria-hidden': 'true' },
                  h('span', { className: 'dsh-ext-settings-preview-line', style: { width: '92%' } }),
                  h('span', { className: 'dsh-ext-settings-preview-line', style: { width: '68%' } }),
                ),
                sample.visible && displaySettings.replyBadgePlacement === 'turn-tail-top'
                  ? h(
                      'span',
                      { className: 'dsh-ext-turn-agent', style: { alignSelf: 'flex-start' } },
                      h(
                        'span',
                        { className: 'dsh-ext-turn-agent-icon', 'aria-hidden': 'true' },
                        h(EngineGlyph, { engineKey: sample.engineKey, uid: `${uidRef.current}_pvt_${sample.key}` }),
                      ),
                      h('span', { className: 'dsh-ext-turn-agent-name' }, sample.agent),
                      h('span', { className: 'dsh-ext-turn-agent-sep', 'aria-hidden': 'true' }, '·'),
                      h('span', { className: 'dsh-ext-turn-agent-model' }, sample.model),
                    )
                  : null,
                displaySettings.replyBadgePlacement === 'turn-tail' || displaySettings.replyBadgePlacement === 'turn-tail-top'
                  ? h('div', { className: 'dsh-ext-settings-preview-subcard', 'aria-hidden': 'true' })
                  : null,
                sample.visible && displaySettings.replyBadgePlacement === 'turn-tail'
                  ? h(
                      'span',
                      { className: 'dsh-ext-turn-agent', style: { alignSelf: 'flex-start' } },
                      h(
                        'span',
                        { className: 'dsh-ext-turn-agent-icon', 'aria-hidden': 'true' },
                        h(EngineGlyph, { engineKey: sample.engineKey, uid: `${uidRef.current}_pvb_${sample.key}` }),
                      ),
                      h('span', { className: 'dsh-ext-turn-agent-name' }, sample.agent),
                      h('span', { className: 'dsh-ext-turn-agent-sep', 'aria-hidden': 'true' }, '·'),
                      h('span', { className: 'dsh-ext-turn-agent-model' }, sample.model),
                    )
                  : null,
                h(
                  'div',
                  { className: 'dsh-ext-settings-preview-actions', 'aria-hidden': 'true' },
                  sample.visible && displaySettings.replyBadgePlacement === 'assistant-actions-start'
                    ? h(
                        'span',
                        { className: 'dsh-ext-settings-preview-inline-icon' },
                        h(EngineGlyph, { engineKey: sample.engineKey, uid: `${uidRef.current}_pvs_${sample.key}` }),
                      )
                    : null,
                  h('span', { className: 'dsh-ext-settings-preview-dot' }),
                  h('span', { className: 'dsh-ext-settings-preview-dot' }),
                  h('span', { className: 'dsh-ext-settings-preview-dot' }),
                  h('span', { className: 'dsh-ext-settings-preview-clock' }, sample.time),
                  sample.visible && displaySettings.replyBadgePlacement === 'assistant-actions'
                    ? h(
                        'span',
                        { className: 'dsh-ext-settings-preview-inline-icon' },
                        h(EngineGlyph, { engineKey: sample.engineKey, uid: `${uidRef.current}_pvi_${sample.key}` }),
                      )
                    : null,
                ),
              ),
            ),
          ),
          displayError
            ? h('div', { className: 'dsh-ext-settings-feedback', 'data-kind': 'err', role: 'alert' }, displayError)
            : null,
        ),
        h(
          'div',
          { className: 'dsh-ext-settings-prefs', 'data-dsh-external-agents-handoff-settings': 'true' },
          h(
            'div',
            { className: 'dsh-ext-settings-prefs-bar' },
            h('h3', { className: 'dsh-ext-settings-prefs-title' }, translate('settings.handoff.title')),
            h(
              'div',
              { className: 'dsh-ext-settings-prefs-controls' },
              h(
                'label',
                {
                  htmlFor: `${uidRef.current}_handoff_tokens`,
                  className: 'dsh-ext-settings-inline-toggle',
                },
                h('span', null, translate('settings.handoff.maxTokens.label')),
                h('input', {
                  id: `${uidRef.current}_handoff_tokens`,
                  type: 'number',
                  min: MIN_HANDOFF_TOKENS,
                  max: MAX_HANDOFF_TOKENS,
                  step: 1024,
                  className: 'dsh-ext-settings-input',
                  style: { width: '104px' },
                  'data-dsh-handoff-max-tokens': 'true',
                  value: handoffInput,
                  disabled: savingHandoff,
                  onChange: (event) => {
                    setHandoffInput(event.target.value);
                    if (handoffFeedback) setHandoffFeedback(null);
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void saveHandoffBudget(handoffInput);
                    }
                  },
                }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-ext-settings-btn',
                  'data-primary': 'true',
                  'data-dsh-handoff-save': 'true',
                  disabled: savingHandoff || String(handoffSettings.maxTokens) === handoffInput.trim(),
                  onClick: () => void saveHandoffBudget(handoffInput),
                },
                savingHandoff ? translate('settings.saving') : translate('settings.save'),
              ),
              handoffSettings.maxTokens !== DEFAULT_HANDOFF_SETTINGS.maxTokens
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-ext-settings-btn',
                      'data-dsh-handoff-reset': 'true',
                      disabled: savingHandoff,
                      onClick: () => void saveHandoffBudget(DEFAULT_HANDOFF_SETTINGS.maxTokens),
                    },
                    translate('settings.reset'),
                  )
                : null,
            ),
          ),
          h('div', { className: 'dsh-ext-settings-hint' }, translate('settings.handoff.maxTokens.hint')),
          handoffFeedback
            ? h(
                'div',
                {
                  className: 'dsh-ext-settings-feedback',
                  'data-kind': handoffFeedback.kind,
                  role: handoffFeedback.kind === 'err' ? 'alert' : 'status',
                },
                handoffFeedback.text,
              )
            : null,
        ),
        !driversSnapshot.loaded
          ? h('div', { className: 'dsh-ext-settings-empty' }, translate('settings.loading'))
          : drivers.length === 0
            ? h('div', { className: 'dsh-ext-settings-empty' }, translate('settings.empty'))
            : h(
                'ul',
                { className: 'dsh-ext-settings-list', ref: listRef },
                drivers.map((driver, index) =>
                  h(ExternalAgentProviderCard, {
                    key: driver.id,
                    driver,
                    driversStore,
                    bridgeCatalogStore,
                    t: translate,
                    uid: uidRef.current,
                    onCloseSettings: close,
                    reordering,
                    dropPosition: drop?.id === driver.id ? drop.position : undefined,
                    onDragStart: startDrag,
                    onDragEnd: endDrag,
                    onStep: (id, step) => void move(id, drivers[index + step]?.id, step < 0 ? 'before' : 'after'),
                  }),
                ),
              ),
      );
    }


    return {
      EngineGlyph,
      inject: ['slots', 'locale', 'sessions', 'modelDirectories', 'uiConversation'],
      apply(ctx) {
        const driversStore = createDriversStore();
        const bridgeCatalogStore = createBridgeCatalogStore();
        driversStore.refresh();
        const routeReaders = new WeakMap();
        const injectRouteProps = (sessionId) => {
          const eventSource = ctx.sessions.binding(sessionId)?.eventSource;
          let readRoute = eventSource && routeReaders.get(eventSource);
          if (!readRoute) {
            readRoute = createReplyRouteReader(eventSource);
            if (eventSource) routeReaders.set(eventSource, readRoute);
          }
          return { eventSource, readRoute, driversStore, directory: ctx.modelDirectories.directoryFor(sessionId).store };
        };
        ctx.uiConversation?.events.register(compactionDefinition);
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: compactionDefinition.kind,
          locale: LOCALE_NS,
        }, CompactionRow));
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'dsh-external-agent-providers/turn-agent-top',
          order: -1000,
          locale: LOCALE_NS,
          inject: injectRouteProps,
        }, TurnAgentTopBadge));
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'dsh-external-agent-providers/turn-agent',
          order: 1000,
          locale: LOCALE_NS,
          inject: injectRouteProps,
        }, TurnAgentBadge));
        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'dsh-external-agent-providers/message-agent',
          order: 100,
          locale: LOCALE_NS,
          inject: injectRouteProps,
        }, MessageAgentActionBadge));
        if (typeof ctx.inject === 'function') {
          ctx.inject(['remote'], (remoteCtx) => {
            if (typeof remoteCtx.remote?.$on !== 'function') return;
            remoteCtx.effect(() => {
              const offAdapters = remoteCtx.remote.$on('llm/adapters-updated', () => {
                driversStore.refresh();
              });
              const offModels = remoteCtx.remote.$on('llm/models-updated', () => {
                driversStore.refresh();
              });
              const offDriverChanged = remoteCtx.remote.$on('external-agent/driver-changed', () => {
                driversStore.refresh();
              });
              return () => {
                try { offAdapters?.(); } catch {}
                try { offModels?.(); } catch {}
                try { offDriverChanged?.(); } catch {}
              };
            }, 'dsh-external-agent-providers: remote driver refresh');
          });
        }
        ctx.effect(() => {
          if (typeof ctx.on !== 'function') return;
          return ctx.on('connection/reset', () => {
            driversStore.refresh();
            bridgeCatalogStore.refresh();
          });
        }, 'dsh-external-agent-providers: connection reset driver refresh');
        ctx.effect(
          () => ctx.locale.register(LOCALE_NS, DICTIONARIES),
          'dsh-external-agent-providers: engine indicator dictionaries',
        );
        const translateSettings =
          typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(LOCALE_NS) : fallbackTranslate;
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: SETTINGS_SECTION_ID,
              order: 12,
              label: () => translateSettings('settings.nav'),
              locale: LOCALE_NS,
              inject: () => ({ driversStore, bridgeCatalogStore }),
            },
            ExternalAgentsSettingsSection,
          ),
        );
        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: SETTINGS_SECTION_ID,
            },
            ExternalAgentsNavIcon,
          ),
        );
        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'dsh-external-agent-providers/engine-indicator',
              order: 10,
              locale: LOCALE_NS,
              inject: (sessionId) => {
                const models = ctx.modelDirectories;
                const sessions = ctx.sessions;
                const available = sessions.subagentAddress(sessionId) === undefined;
                const directory = models.directoryFor(sessionId);
                return {
                  available,
                  modelSelection: sessions.binding?.(sessionId)?.session?.projections?.faceOf('modelSelection'),
                  directory: directory.store,
                  driversStore,
                  load: () => {
                    if (available) directory.load().catch(() => {});
                  },
                  select: (selection) =>
                    available ? directory.select(selection) : Promise.resolve(undefined),
                };
              },
            },
            EngineIndicator,
          ),
        );
        ctx.slots.inject('conversation.input.model.options', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.model.options',
              id: 'dsh-external-agent-providers/model-options-sync',
              order: -1,
              locale: LOCALE_NS,
              inject: (sessionId) => {
                const models = ctx.modelDirectories;
                const sessions = ctx.sessions;
                const available = sessions.subagentAddress(sessionId) === undefined;
                const directory = models.directoryFor(sessionId);
                return {
                  available,
                  directory: directory.store,
                  driversStore,
                };
              },
            },
            ModelOptionsSyncBanner,
          ),
        );
      },
    };
  },
});
