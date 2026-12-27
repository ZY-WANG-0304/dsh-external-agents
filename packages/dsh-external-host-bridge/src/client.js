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
    const SESSION_CAPABILITY_CLASS_IDS = Object.freeze(['mcp', 'skills']);

    const normalizeClassOverrides = (raw, fallback) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return fallback && typeof fallback === 'object' && !Array.isArray(fallback) ? { ...fallback } : {};
      }
      const next = {};
      for (const id of SESSION_CAPABILITY_CLASS_IDS) {
        if (typeof raw[id] === 'boolean') next[id] = raw[id];
      }
      return next;
    };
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
        'status.ptc.label': '{engine} + Harness 工具 · PTC',
        'status.ptc.detail':
          '{engine} 直接选择工具。Harness 通过 run_code 执行宿主工具，并沿用当前审批规则。',
        'status.minimal.label': '仅 {engine} 原生工具',
        'status.minimal.detail':
          '仅使用 {engine} 自带能力，不接入 Harness 插件、技能与环境上下文。',
        'status.context_only.label': '{engine} · 仅宿主上下文',
        'status.context_only.detail':
          '{engine} 暂不支持按轮挂载 Harness MCP 工具；仍可传递原生技能（若支持）并注入当前环境上下文，文件读写与终端由 {engine} 原生执行。',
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
        'menu.action.reset': '恢复默认',
        'menu.action.resetTitle': '恢复为当前 provider 的默认桥接配置',
        'menu.toggle.desc.on': '下一轮将向 {engine} 传递 DSH 技能、MCP 配置、可桥接的 DSH 工具与宿主上下文。',
        'menu.toggle.desc.off': '已关闭；下一轮起仅使用 {engine} 原生工具，不再挂载 Harness 能力。',
        'menu.toggle.desc.context_only': '当前引擎不支持 MCP 工具，开启时仅向 {engine} 注入宿主上下文。',
        'menu.toggle.desc.minimal': '当前「Minimal」模式本身不桥接 Harness 工具。',
        'menu.toggle.desc.global_off': '已在全局配置中关闭宿主桥接插件，无法在单会话中开启。',
        'menu.section.capabilities': '桥接能力',
        'menu.section.skills': '技能',
        'menu.section.mcp': 'MCP',
        'menu.section.tools': '工具',
        'menu.section.officialTools': '官方工具',
        'menu.section.userTools': '用户插件工具',
        'menu.skills.desc': 'DSH 技能由各 provider 原生加载；这里选择向该 provider 传递哪些 skill。',
        'menu.skills.tool': '通过宿主的 skill 工具按需加载技能。',
        'menu.mcp.reason.policy-excluded': '工具策略已排除',
        'menu.skills.groupsShow': '查看分组',
        'menu.skills.groupsHide': '收起分组',
        'menu.skills.empty': '当前 profile 没有可传递的 DSH 技能。',
        'menu.skills.unsupported': '当前 provider 不支持原生 skills；不能传递 DSH skill。',
        'menu.skills.groupDesc': '来自 {name} 的技能；由 provider 原生加载。',
        'menu.mcp.desc': 'DSH 配置的 MCP server 交给 provider 自己的 MCP client 连接；按 server 开关，不逐工具代理。',
        'menu.mcp.serversShow': '查看服务',
        'menu.mcp.serversHide': '收起服务',
        'menu.mcp.interfacesShow': '查看接口',
        'menu.mcp.interfacesHide': '收起接口',
        'menu.mcp.interfacesEmpty': '当前 DSH 视野里没有可展示的接口。',
        'menu.mcp.empty': '当前 profile 没有配置 MCP server。',
        'menu.mcp.serverDesc': '由 provider 原生连接该 MCP server。',
        'menu.mcp.toolCount': '{count} 工具',
        'menu.mcp.reason.class-off': 'MCP 已关闭',
        'menu.mcp.reason.driver-unsupported': '当前 provider 不支持 MCP',
        'menu.mcp.reason.plan-mode': 'Plan 模式不传递 MCP',
        'menu.mcp.reason.server-disabled': 'DSH 中已禁用',
        'menu.mcp.reason.credential-managed': '凭据由 DSH 管理，需代理模式',
        'menu.mcp.reason.unsupported': '传输方式不支持',
        'menu.mcp.reason.session-disabled': '本会话已关闭',
        'menu.tools.flatDesc': 'DSH host tools；分为官方工具与用户插件工具，组内保持 DSH 注册顺序。',
        'menu.tools.officialDesc': 'DSH 官方预装工具；组内按 DSH 注册顺序。',
        'menu.tools.userDesc': '用户安装插件注册的工具；组内按 DSH 注册顺序。',
        'menu.tools.official': '官方工具',
        'menu.tools.userPlugins': '用户插件工具',
        'menu.officialToolTag.plugin': '插件管理',
        'menu.officialToolTag.schedule': '定时任务',
        'menu.officialToolTag.goal': '目标',
        'menu.officialToolTag.session': '会话检索',
        'menu.officialToolTag.cordis': 'Cordis',
        'menu.officialToolTag.team': '智能体团队',
        'menu.officialToolTag.worktree': '工作树',
        'menu.officialToolTag.workflow': '工作流',
        'menu.officialToolTag.ralph': 'Ralph',
        'menu.officialToolTag.ask-user': '向用户提问',
        'menu.officialToolTag.present': '展示',
        'menu.officialToolTag.action-cards': '操作卡片',
        'menu.officialToolTag.mcp-resources': 'MCP 资源',
        'menu.officialToolTag.subagent': '子智能体',
        'menu.officialToolTag.web': '联网',
        'menu.officialToolTag.office': 'Office',
        'menu.tools.searchPlaceholder': '搜索技能、MCP、工具或上下文',
        'menu.tools.searchEmpty': '没有匹配的技能、MCP 或工具。',
        'menu.section.count': '{enabled}/{total}',
        'menu.action.all': '全选',
        'menu.action.none': '全不选',
        'menu.item.hostContext.name': '宿主上下文',
        'menu.item.hostContext.desc': '为外部智能体提供 DSH 宿主环境与会话历史上下文',
        'menu.item.hostContext.optionsShow': '查看选项',
        'menu.item.hostContext.optionsHide': '收起选项',
        'menu.item.hostInfo.name': '宿主信息注入',
        'menu.item.hostInfo.desc': '主动注入当前工作区、配置与预设说明',
        'menu.item.historyRecall.name': '会话历史召回',
        'menu.item.historyRecall.desc': '允许外部智能体按需查阅当前会话历史',
        'menu.item.hostContext.previewShow': '查看内容',
        'menu.item.hostContext.previewHide': '收起内容',
        'menu.item.hostContext.previewEmpty': '当前会话无可注入的宿主上下文内容。',
        'menu.tools.loading': '正在读取可桥接工具…',
        'menu.tools.empty': '当前模式下没有可桥接的 Harness 工具。',
        'menu.tools.mcpUnsupported': '{engine} 不支持按轮 MCP，DSH 宿主工具无法桥接；仍可注入宿主上下文与使用原生技能（若支持）。',
        'menu.tools.planMode': '当前处于 Plan 模式，仅开放只读 Harness 工具；只能关闭已支持项。',
        'menu.item.switchAria': '切换 {name}',
        'menu.class.mcp': 'MCP',
        'menu.class.skills': '技能',
        'menu.class.subagents': '子智能体',
        'menu.class.web': '联网',
        'menu.class.count': '{enabled}/{total} 工具',
        'menu.class.ratio': '{enabled}/{total}',
        'menu.class.mcpCount': '{enabled}/{total} server',
        'menu.class.skillCount': '{enabled}/{total} 技能',
        'menu.class.skillsShow': '查看技能',
        'menu.class.skillsHide': '收起技能',
        'menu.class.unconfigured': '未配置',
        'menu.class.unconfiguredHint': '当前 profile/会话没有这一类可桥接的工具。',
        'menu.class.empty': '当前会话没有可桥接的工具',
        'menu.class.mcp.desc': '来自 DSH MCP 配置的工具；同一服务若也在外部 CLI 中配置，会出现两套。',
        'menu.class.skills.desc': 'DSH 技能；展开后可逐个开关。',
        'menu.class.subagents.desc': 'DSH 子智能体工具，使用宿主模型路由与审批。',
        'menu.class.web.desc': 'DSH 的 web_search / web_fetch；外部 CLI 通常自带联网。',
        'menu.kind.A': '宿主独占',
        'menu.kind.C': '可选',
        'menu.kind.AC': '宿主/可选',
        'menu.kind.B': '原生',
        'menu.group.show': '查看工具',
        'menu.group.hide': '收起工具',
        'menu.group.plugin': 'Plugin Manager',
        'menu.group.plugin.desc': '管理 DSH 插件（plugin_manager）',
        'menu.group.schedule': 'Schedule',
        'menu.group.schedule.desc': '定时任务能力（schedule_*）',
        'menu.group.goal': 'Goal',
        'menu.group.goal.desc': '会话目标能力（goal）',
        'menu.group.session': 'Session Query',
        'menu.group.session.desc': '会话检索与追踪（session_*）',
        'menu.group.cordis': 'Cordis',
        'menu.group.cordis.desc': 'Cordis 运行时与插件开发（cordis_*）',
        'menu.group.team': 'Agent Team',
        'menu.group.team.desc': '团队任务与协作（team_task_*、spawn_teammate）',
        'menu.group.worktree': 'Worktree',
        'menu.group.worktree.desc': '工作树创建（create_worktree）',
        'menu.group.workflow': 'Workflow',
        'menu.group.workflow.desc': '工作流能力（workflow）',
        'menu.group.ralph': 'Ralph',
        'menu.group.ralph.desc': '循环执行能力（ralph）',
        'menu.group.ask-user': 'Ask User',
        'menu.group.ask-user.desc': '向用户提问（ask_user_question）',
        'menu.group.present': 'Present',
        'menu.group.present.desc': '展示内容（present）',
        'menu.group.action-cards': 'Action Cards',
        'menu.group.action-cards.desc': '操作卡片（propose_action）',
        'menu.group.lsp': 'LSP',
        'menu.group.lsp.desc': '语言服务能力（lsp）',
        'menu.group.mcp-resources': 'MCP Resources',
        'menu.group.mcp-resources.desc': '列出和读取 MCP 资源（list_mcp_resources 等）',
        'menu.group.other': '其他',
        'menu.group.other.desc': '其他宿主工具',
        'menu.group.prefixDesc': '来自插件/来源 {name} 的工具',
        'menu.kind.plugin': '插件',
        'menu.kind.builtin': '内置插件',
        'menu.kind.other': '其他',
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
        'status.ptc.label': '{engine} + Harness tools · PTC',
        'status.ptc.detail':
          '{engine} selects tools by name. Harness runs host tools through run_code using the current approval policy.',
        'status.minimal.label': '{engine} native tools only',
        'status.minimal.detail':
          'Uses only {engine} native tools without Harness plugins, skills, or host context.',
        'status.context_only.label': '{engine} · host context only',
        'status.context_only.detail':
          '{engine} does not support per-turn Harness MCP tools yet; native skills (when supported) and host environment context can still be provided while file editing and shell run natively in {engine}.',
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
        'menu.action.reset': 'Reset',
        'menu.action.resetTitle': 'Restore this provider’s default bridge settings',
        'menu.toggle.desc.on': 'Next turn exposes Harness tools and host context to {engine}.',
        'menu.toggle.desc.off': 'Off; next turn uses {engine} native tools only without Harness bridging.',
        'menu.toggle.desc.context_only': 'This engine does not support MCP tools; enabling injects host context only.',
        'menu.toggle.desc.minimal': 'The "Minimal" mode does not bridge Harness tools.',
        'menu.toggle.desc.global_off': 'Host bridging is disabled globally in plugin config.',
        'menu.section.capabilities': 'Bridged capabilities',
        'menu.section.skills': 'Skills',
        'menu.section.mcp': 'MCP',
        'menu.section.tools': 'Tools',
        'menu.section.officialTools': 'Official tools',
        'menu.section.userTools': 'User plugin tools',
        'menu.skills.desc': 'DSH skills are loaded by each provider natively; choose which skills are passed to this provider.',
        'menu.skills.tool': 'Load skills on demand through the host skill tool.',
        'menu.mcp.reason.policy-excluded': 'Excluded by tool policy',
        'menu.skills.groupsShow': 'Show groups',
        'menu.skills.groupsHide': 'Hide groups',
        'menu.skills.empty': 'This profile has no DSH skills to pass.',
        'menu.skills.unsupported': 'This provider has no native skills support; DSH skills cannot be passed.',
        'menu.skills.groupDesc': 'Skills from {name}; loaded natively by the provider.',
        'menu.mcp.desc': 'DSH MCP server configs are connected by the provider\'s own MCP client; server-level switches, no per-tool proxy.',
        'menu.mcp.serversShow': 'Show servers',
        'menu.mcp.serversHide': 'Hide servers',
        'menu.mcp.interfacesShow': 'Show interfaces',
        'menu.mcp.interfacesHide': 'Hide interfaces',
        'menu.mcp.interfacesEmpty': 'No interfaces are currently visible to DSH for this server.',
        'menu.mcp.empty': 'This profile has no configured MCP servers.',
        'menu.mcp.serverDesc': 'The provider connects to this MCP server natively.',
        'menu.mcp.toolCount': '{count} tools',
        'menu.mcp.reason.class-off': 'MCP is off',
        'menu.mcp.reason.driver-unsupported': 'Current provider does not support MCP',
        'menu.mcp.reason.plan-mode': 'MCP is not passed in Plan mode',
        'menu.mcp.reason.server-disabled': 'Disabled in DSH',
        'menu.mcp.reason.credential-managed': 'Credentials are DSH-managed; proxy mode required',
        'menu.mcp.reason.unsupported': 'Unsupported transport',
        'menu.mcp.reason.session-disabled': 'Disabled in this session',
        'menu.tools.flatDesc': 'DSH host tools; official tools and user-plugin tools are grouped, preserving DSH registration order inside each group.',
        'menu.tools.officialDesc': 'Tools from DSH official preinstalled packages; DSH registration order.',
        'menu.tools.userDesc': 'Tools registered by user-installed plugins; DSH registration order.',
        'menu.tools.official': 'Official tools',
        'menu.tools.userPlugins': 'User plugin tools',
        'menu.officialToolTag.plugin': 'Plugin Manager',
        'menu.officialToolTag.schedule': 'Schedule',
        'menu.officialToolTag.goal': 'Goal',
        'menu.officialToolTag.session': 'Session Query',
        'menu.officialToolTag.cordis': 'Cordis',
        'menu.officialToolTag.team': 'Agent Team',
        'menu.officialToolTag.worktree': 'Worktree',
        'menu.officialToolTag.workflow': 'Workflow',
        'menu.officialToolTag.ralph': 'Ralph',
        'menu.officialToolTag.ask-user': 'Ask User',
        'menu.officialToolTag.present': 'Present',
        'menu.officialToolTag.action-cards': 'Action Cards',
        'menu.officialToolTag.mcp-resources': 'MCP Resources',
        'menu.officialToolTag.subagent': 'Subagent',
        'menu.officialToolTag.web': 'Web',
        'menu.officialToolTag.office': 'Office',
        'menu.tools.searchPlaceholder': 'Search skills, MCP, tools, or context',
        'menu.tools.searchEmpty': 'No matching skills, MCP servers, or tools.',
        'menu.section.count': '{enabled}/{total}',
        'menu.action.all': 'All',
        'menu.action.none': 'None',
        'menu.item.hostContext.name': 'Host context',
        'menu.item.hostContext.desc': 'Provide DSH host environment and session history context',
        'menu.item.hostContext.optionsShow': 'Show options',
        'menu.item.hostContext.optionsHide': 'Hide options',
        'menu.item.hostInfo.name': 'Host info injection',
        'menu.item.hostInfo.desc': 'Inject workspace, config, and preset guidance',
        'menu.item.historyRecall.name': 'Session history recall',
        'menu.item.historyRecall.desc': 'Allow querying earlier turns in this session on demand',
        'menu.item.hostContext.previewShow': 'View content',
        'menu.item.hostContext.previewHide': 'Hide content',
        'menu.item.hostContext.previewEmpty': 'No host context content will be injected in this session.',
        'menu.tools.loading': 'Loading bridgeable tools…',
        'menu.tools.empty': 'No bridgeable Harness tools in this mode.',
        'menu.tools.mcpUnsupported': '{engine} does not support per-turn MCP; DSH host tools cannot be bridged. Host context and native skills (when supported) remain available.',
        'menu.tools.planMode': 'Plan mode is active; only read-only Harness tools are available to toggle.',
        'menu.item.switchAria': 'Toggle {name}',
        'menu.class.mcp': 'MCP',
        'menu.class.skills': 'Skills',
        'menu.class.subagents': 'Subagents',
        'menu.class.web': 'Web',
        'menu.class.count': '{enabled}/{total} tools',
        'menu.class.ratio': '{enabled}/{total}',
        'menu.class.mcpCount': '{enabled}/{total} servers',
        'menu.class.skillCount': '{enabled}/{total} skills',
        'menu.class.skillsShow': 'Show skills',
        'menu.class.skillsHide': 'Hide skills',
        'menu.class.unconfigured': 'Not configured',
        'menu.class.unconfiguredHint': 'No bridgeable tools of this class in the current profile/session.',
        'menu.class.empty': 'No bridgeable tools in this session',
        'menu.class.mcp.desc': 'Tools from DSH MCP configuration; the same server in the external CLI appears twice.',
        'menu.class.skills.desc': 'DSH skills; expand to toggle individual skills.',
        'menu.class.subagents.desc': 'DSH subagent tools using host model routes and approvals.',
        'menu.class.web.desc': 'DSH web_search / web_fetch; external CLIs usually bring their own web access.',
        'menu.kind.A': 'Host',
        'menu.kind.C': 'Optional',
        'menu.kind.AC': 'Host/optional',
        'menu.kind.B': 'Native',
        'menu.group.show': 'Show tools',
        'menu.group.hide': 'Hide tools',
        'menu.group.plugin': 'Plugin Manager',
        'menu.group.plugin.desc': 'Plugin management (plugin_manager)',
        'menu.group.schedule': 'Schedule',
        'menu.group.schedule.desc': 'Scheduled-task capabilities (schedule_*)',
        'menu.group.goal': 'Goal',
        'menu.group.goal.desc': 'Session goal capabilities (goal)',
        'menu.group.session': 'Session Query',
        'menu.group.session.desc': 'Session search and tracing (session_*)',
        'menu.group.cordis': 'Cordis',
        'menu.group.cordis.desc': 'Cordis runtime and plugin development (cordis_*)',
        'menu.group.team': 'Agent Team',
        'menu.group.team.desc': 'Team tasks and collaboration (team_task_*, spawn_teammate)',
        'menu.group.worktree': 'Worktree',
        'menu.group.worktree.desc': 'Worktree creation (create_worktree)',
        'menu.group.workflow': 'Workflow',
        'menu.group.workflow.desc': 'Workflow capabilities (workflow)',
        'menu.group.ralph': 'Ralph',
        'menu.group.ralph.desc': 'Loop execution capabilities (ralph)',
        'menu.group.ask-user': 'Ask User',
        'menu.group.ask-user.desc': 'Ask the user (ask_user_question)',
        'menu.group.present': 'Present',
        'menu.group.present.desc': 'Present content (present)',
        'menu.group.action-cards': 'Action Cards',
        'menu.group.action-cards.desc': 'Action cards (propose_action)',
        'menu.group.lsp': 'LSP',
        'menu.group.lsp.desc': 'Language server capabilities (lsp)',
        'menu.group.mcp-resources': 'MCP Resources',
        'menu.group.mcp-resources.desc': 'List and read MCP resources (list_mcp_resources, etc.)',
        'menu.group.other': 'Other',
        'menu.group.other.desc': 'Other host tools',
        'menu.group.prefixDesc': 'Tools from plugin/source {name}',
        'menu.kind.plugin': 'Plugin',
        'menu.kind.builtin': 'Built-in plugin',
        'menu.kind.other': 'Other',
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
      '.dsh-host-bridge-menu{width:360px;max-width:min(380px,calc(100vw - 24px));padding:0!important;overflow:hidden}',
      '.dsh-host-bridge-popover{display:flex;flex-direction:column;max-height:min(620px,calc(100dvh - 104px));font-family:var(--dsw-font-family,inherit);color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-popover-top{flex:none;display:flex;flex-direction:column;border-bottom:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.14))}',
      '.dsh-host-bridge-popover-header{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 14px 8px}',
      '.dsh-host-bridge-popover-header-actions{flex:none;display:inline-flex;align-items:center;gap:8px}',
      '.dsh-host-bridge-reset-btn{appearance:none;display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 7px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));border-radius:var(--dsw-radius-xs,4px);background:transparent;font:inherit;font-size:11px;line-height:16px;font-weight:500;color:var(--dsw-alias-label-secondary,rgba(90,90,90,.92));white-space:nowrap;cursor:pointer;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease,opacity 120ms ease}',
      '.dsh-host-bridge-reset-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,inherit);border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.28))}',
      '.dsh-host-bridge-reset-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b82f6));outline-offset:1px}',
      '.dsh-host-bridge-reset-btn:disabled{opacity:.38;cursor:default}',
      '.dsh-host-bridge-popover-title{display:inline-flex;align-items:center;gap:7px;font-size:13px;line-height:18px;font-weight:600;letter-spacing:-0.01em;color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-popover-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:10px 10px 10px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
      '.dsh-host-bridge-popover-footer{flex:none;display:flex;flex-direction:column;gap:4px;padding:8px 14px 10px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.1))}',
      '.dsh-host-bridge-class-list{flex:none;display:flex;flex-direction:column;gap:8px}',
      '.dsh-host-bridge-card{flex:none;display:flex;flex-direction:column;border-radius:var(--dsw-radius-md,10px);border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.14));background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.72));overflow:hidden}',
      '.dsh-host-bridge-card-items{display:flex;flex-direction:column;padding:4px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.1))}',
      '.dsh-host-bridge-section-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:9px 11px}',
      '.dsh-host-bridge-section-head[data-sub="true"]{padding:8px 11px;border-top:0.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.1))}',
      '.dsh-host-bridge-section-head[data-sub="true"]:first-child{border-top:none}',
      '.dsh-host-bridge-tool-search-row{padding:0 12px 10px}',
      '.dsh-host-bridge-tool-search-wrap{position:relative;display:flex;align-items:center}',
      '.dsh-host-bridge-tool-search-icon{position:absolute;left:9px;display:inline-flex;align-items:center;justify-content:center;width:13px;height:13px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.75));pointer-events:none}',
      '.dsh-host-bridge-tool-search-icon svg{width:13px;height:13px;display:block}',
      '.dsh-host-bridge-tool-search{box-sizing:border-box;width:100%;height:30px;padding:0 10px 0 28px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.06));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:18px;outline:none;transition:border-color 120ms ease,background-color 120ms ease,box-shadow 120ms ease}',
      '.dsh-host-bridge-tool-search::placeholder{color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.8))}',
      '.dsh-host-bridge-tool-search:focus{border-color:var(--dsw-alias-border-selected,var(--dsw-alias-state-business-primary,#3b82f6));background:var(--dsw-alias-bg-layer-1,transparent);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b82f6)) 18%,transparent)}',
      '.dsh-host-bridge-section-title{display:inline-flex;align-items:center;gap:5px;font-size:12.5px;line-height:17px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-section-actions{flex:none;display:inline-flex;align-items:center;gap:6px;padding-top:1px}',
      '.dsh-host-bridge-disclosure{appearance:none;display:inline-flex;align-items:center;gap:3px;flex:none;border:none;background:transparent;padding:2px 6px;margin:-2px 0;border-radius:var(--dsw-radius-xs,4px);font:inherit;font-size:11px;line-height:16px;font-weight:500;color:var(--dsw-alias-label-secondary,rgba(90,90,90,.92));white-space:nowrap;cursor:pointer;transition:background-color 120ms ease,color 120ms ease}',
      '.dsh-host-bridge-disclosure:first-child{margin-left:-6px}',
      '.dsh-host-bridge-disclosure:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,inherit)}',
      '.dsh-host-bridge-disclosure:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b82f6));outline-offset:1px}',
      '.dsh-host-bridge-disclosure:disabled{opacity:.4;cursor:not-allowed}',
      '.dsh-host-bridge-disclosure-chevron{display:inline-flex;align-items:center;justify-content:center;width:10px;height:10px;color:var(--dsw-alias-label-tertiary,currentColor);transition:transform 140ms ease}',
      '.dsh-host-bridge-disclosure-chevron svg{width:10px;height:10px;display:block}',
      '.dsh-host-bridge-disclosure[aria-expanded="true"] .dsh-host-bridge-disclosure-chevron{transform:rotate(90deg)}',
      '.dsh-host-bridge-cap-list{display:flex;flex-direction:column;gap:2px;max-height:224px;overflow-y:auto;margin:0 8px 8px;padding:4px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.05));--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
      '.dsh-host-bridge-cap-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 8px;border-radius:var(--dsw-radius-sm,8px);transition:background-color 120ms ease}',
      '.dsh-host-bridge-cap-item:hover:not([data-disabled="true"]):not([data-readonly="true"]){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}',
      '.dsh-host-bridge-cap-item[data-readonly="true"]{padding:5px 7px;cursor:default}',
      '.dsh-host-bridge-cap-item[data-disabled="true"]{opacity:.62}',
      '.dsh-host-bridge-cap-item[data-disabled="true"] .dsh-host-bridge-cap-name{color:var(--dsw-alias-label-secondary,rgba(100,100,100,.92))}',
      '.dsh-host-bridge-skill-list{display:flex;flex-direction:column;gap:2px;max-height:210px;overflow-y:auto;margin:2px 4px 6px;padding:4px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.05));--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}',
      '.dsh-host-bridge-cap-body{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}',
      '.dsh-host-bridge-cap-top{display:flex;align-items:center;gap:6px;min-width:0}',
      '.dsh-host-bridge-cap-name{font-size:12px;line-height:17px;font-weight:520;color:var(--dsw-alias-label-primary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-host-bridge-cap-name[data-mono="true"]{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;font-weight:500}',
      '.dsh-host-bridge-cap-tag{flex:none;display:inline-flex;align-items:center;height:17px;padding:0 6px;border-radius:999px;font-size:10.5px;line-height:15px;font-weight:500;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.09));color:var(--dsw-alias-label-secondary,rgba(110,110,110,.92))}',
      '.dsh-host-bridge-cap-tag[data-tone="subtle"]{border-radius:var(--dsw-radius-xs,4px);height:16px;padding:0 5px;font-size:10px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85))}',
      '.dsh-host-bridge-cap-desc{font-size:11px;line-height:15.5px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal}',
      '.dsh-host-bridge-cap-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:1px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85))}',
      '.dsh-host-bridge-meta-sep{opacity:.45;user-select:none}',
      '.dsh-host-bridge-status{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%}',
      '.dsh-host-bridge-status-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-host-bridge-status-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#9ca3af)}',
      '.dsh-host-bridge-status-dot[data-state="ok"]{background:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.dsh-host-bridge-status-dot[data-state="warn"]{background:var(--dsw-alias-state-warn-primary,#d97706)}',
      '.dsh-host-bridge-cap-switch{flex:none;display:inline-flex;align-items:center;justify-content:flex-end}',
      '.dsh-host-bridge-cap-switch[data-size="sm"]{transform:scale(0.86);transform-origin:right center}',
      '.dsh-host-bridge-cap-switch[data-size="xs"]{transform:scale(0.78);transform-origin:right center}',
      '.dsh-host-bridge-context-card{display:flex;flex-direction:column;gap:0}',
      '.dsh-host-bridge-context-row{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:9px 11px}',
      '.dsh-host-bridge-context-meta{display:flex;align-items:center;gap:6px;margin-top:3px}',
      '.dsh-host-bridge-context-preview{margin:0 10px 10px;padding:8px 9px;max-height:156px;overflow:auto;border-radius:var(--dsw-radius-sm,8px);border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));background:var(--dsw-alias-bg-module-platform,rgba(128,128,128,.05));font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:10.5px;line-height:15px;color:var(--dsw-alias-label-secondary,rgba(80,80,80,.95));white-space:pre-wrap;word-break:break-word}',
      '.dsh-host-bridge-empty{margin:0;padding:8px 11px;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.85));white-space:normal}',
      '.dsh-host-bridge-popover-note{margin:0;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.82));white-space:normal}',
      '.dsh-host-bridge-popover-error{margin:0;font-size:11.5px;line-height:16px;color:var(--dsw-alias-state-error-primary,#dc2626);white-space:normal}',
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
      const deferredReads = new Map();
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
        historyRecall:
          typeof raw?.historyRecall === 'boolean' ? raw.historyRecall : fallback?.historyRecall !== false,
        toolsEnabled:
          typeof raw?.toolsEnabled === 'boolean'
            ? raw.toolsEnabled
            : typeof raw?.tools === 'boolean'
              ? raw.tools
              : fallback?.toolsEnabled !== false && fallback?.tools !== false,
        disabledTools: Array.isArray(raw?.disabledTools)
          ? raw.disabledTools.filter((item) => typeof item === 'string')
          : Array.isArray(fallback?.disabledTools)
            ? fallback.disabledTools
            : EMPTY_TOOLS_LIST,
        disabledSkills: Array.isArray(raw?.disabledSkills)
          ? raw.disabledSkills.filter((item) => typeof item === 'string')
          : Array.isArray(fallback?.disabledSkills)
            ? fallback.disabledSkills
            : EMPTY_TOOLS_LIST,
        disabledMcpServers: Array.isArray(raw?.disabledMcpServers)
          ? raw.disabledMcpServers.filter((item) => typeof item === 'string')
          : Array.isArray(fallback?.disabledMcpServers)
            ? fallback.disabledMcpServers
            : EMPTY_TOOLS_LIST,
        classOverrides: normalizeClassOverrides(raw?.classOverrides, fallback?.classOverrides),
      });

      const loadSession = (sessionId, context = '') => {
        if (typeof sessionId !== 'string' || !sessionId.trim()) return Promise.resolve(null);
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
          return Promise.resolve(null);
        }
        if (pendingWritesBySessionId.has(sessionId)) {
          if (context) deferredReads.set(sessionId, context);
          return Promise.resolve(null);
        }
        const existingRead = inflightReads.get(sessionId);
        if (existingRead?.context === context && isCurrentVersion(sessionId, existingRead.version)) {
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
                historyRecallSupported: payload.historyRecallSupported !== false,
                hasSessionOverrides:
                  typeof payload.hasSessionOverrides === 'boolean'
                    ? payload.hasSessionOverrides
                    : undefined,
                classPolicies:
                  payload.classPolicies && typeof payload.classPolicies === 'object'
                    ? payload.classPolicies
                    : prev.metaBySessionId?.[sessionId]?.classPolicies || {},
                skills: Array.isArray(payload.skills)
                  ? payload.skills
                  : prev.metaBySessionId?.[sessionId]?.skills || [],
                skillGroups: Array.isArray(payload.skillGroups)
                  ? payload.skillGroups
                  : prev.metaBySessionId?.[sessionId]?.skillGroups || [],
                mcpServers: Array.isArray(payload.mcpServers)
                  ? payload.mcpServers
                  : prev.metaBySessionId?.[sessionId]?.mcpServers || [],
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
        inflightReads.set(sessionId, { context, version: reqVersion, promise: req });
        return req;
      };

      const updateSession = async (sessionId, patch, currentState) => {
        if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
        if (typeof window === 'undefined' || typeof window.fetch !== 'function') return null;
        const reqVersion = nextVersion(sessionId);
        pendingWritesBySessionId.set(sessionId, (pendingWritesBySessionId.get(sessionId) || 0) + 1);
        const previousOverride = snapshot.bySessionId[sessionId];
        const optimistic = patch?.reset === true
          ? normalizeState({
              enabled: true,
              hostContext: true,
              historyRecall: true,
              toolsEnabled: true,
              disabledTools: EMPTY_TOOLS_LIST,
              disabledSkills: EMPTY_TOOLS_LIST,
              disabledMcpServers: EMPTY_TOOLS_LIST,
              classOverrides: {},
            })
          : normalizeState(patch, currentState || previousOverride);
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
                historyRecallSupported: payload.historyRecallSupported !== false,
                hasSessionOverrides:
                  typeof payload.hasSessionOverrides === 'boolean'
                    ? payload.hasSessionOverrides
                    : undefined,
                classPolicies:
                  payload.classPolicies && typeof payload.classPolicies === 'object'
                    ? payload.classPolicies
                    : prev.metaBySessionId?.[sessionId]?.classPolicies || {},
                skills: Array.isArray(payload.skills)
                  ? payload.skills
                  : prev.metaBySessionId?.[sessionId]?.skills || [],
                skillGroups: Array.isArray(payload.skillGroups)
                  ? payload.skillGroups
                  : prev.metaBySessionId?.[sessionId]?.skillGroups || [],
                mcpServers: Array.isArray(payload.mcpServers)
                  ? payload.mcpServers
                  : prev.metaBySessionId?.[sessionId]?.mcpServers || [],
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
            const context = deferredReads.get(sessionId);
            deferredReads.delete(sessionId);
            if (context) void loadSession(sessionId, context);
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

    function ChevronRightIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 12 12',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.6',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M4.5 2.5L8 6L4.5 9.5' }),
      );
    }

    function SearchIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: '7.2', cy: '7.2', r: '4.7' }),
        h('path', { d: 'M10.8 10.8L13.8 13.8' }),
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
      const [expandedGroups, setExpandedGroups] = React.useState({});
      const [toolsQuery, setToolsQuery] = React.useState('');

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
          sessionBridgeStore.loadSession(sessionId, JSON.stringify([presetId, dirState?.current?.provider]));
        }
      }, [menuOpen, sessionId, presetId, dirState?.current?.provider, sessionBridgeStore]);

      React.useEffect(() => {
        setMenuOpen(false);
        setContextPreviewOpen(false);
        setExpandedGroups({});
        setToolsQuery('');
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
      const historyRecallEnabled = effectiveSource?.historyRecall !== false;
      const toolsEnabled =
        effectiveSource?.toolsEnabled !== false && effectiveSource?.tools !== false;
      const disabledTools = Array.isArray(effectiveSource?.disabledTools)
        ? effectiveSource.disabledTools
        : EMPTY_TOOLS_LIST;
      const disabledToolSet = new Set(disabledTools);
      const disabledSkills = Array.isArray(effectiveSource?.disabledSkills)
        ? effectiveSource.disabledSkills
        : EMPTY_TOOLS_LIST;
      const disabledSkillSet = new Set(disabledSkills);
      const disabledMcpServers = Array.isArray(effectiveSource?.disabledMcpServers)
        ? effectiveSource.disabledMcpServers
        : EMPTY_TOOLS_LIST;
      const disabledMcpSet = new Set(disabledMcpServers);
      const classOverrides = normalizeClassOverrides(effectiveSource?.classOverrides);
      const currentSessionState = {
        enabled: sessionBridgeEnabled,
        hostContext: hostContextEnabled,
        historyRecall: historyRecallEnabled,
        toolsEnabled,
        disabledTools,
        disabledSkills,
        disabledMcpServers,
        classOverrides,
      };
      const skillList =
        presetId !== 'minimal' && Array.isArray(sessionMeta?.skills) ? sessionMeta.skills : [];
      const skillGroups =
        presetId !== 'minimal' && Array.isArray(sessionMeta?.skillGroups)
          ? sessionMeta.skillGroups
          : [];
      const mcpServers =
        presetId !== 'minimal' && Array.isArray(sessionMeta?.mcpServers)
          ? sessionMeta.mcpServers
          : [];
      const classPolicies =
        sessionMeta?.classPolicies && typeof sessionMeta.classPolicies === 'object'
          ? sessionMeta.classPolicies
          : {};
      const supportsMcpServers = activeDriver.capabilities?.mcpServers !== false;
      const nativeSkills = activeDriver.capabilities?.skills === true;
      const supportsSkills = nativeSkills || supportsMcpServers;
      const skillsClassEnabled = classPolicies.skills !== false && supportsSkills;
      const mcpClassEnabled = classPolicies.mcp !== false;

      const supportsSystemPromptAppend = activeDriver.capabilities?.systemPromptAppend !== false;
      const hostContextPreview =
        typeof sessionMeta?.hostContextPreview === 'string' ? sessionMeta.hostContextPreview : '';
      const hostContextSupported =
        globalEnabled && presetId !== 'minimal' && sessionMeta?.hostContextSupported !== false;
      const historyRecallSupported =
        globalEnabled &&
        presetId !== 'minimal' &&
        supportsMcpServers &&
        sessionMeta?.historyRecallSupported !== false;
      const candidateTools =
        globalEnabled && presetId !== 'minimal' && supportsMcpServers && Array.isArray(sessionTools)
          ? sessionTools
          : EMPTY_TOOLS_LIST;
      const enabledToolsCount = candidateTools.reduce(
        (count, tool) => (toolsEnabled && !disabledToolSet.has(tool.name) ? count + 1 : count),
        0,
      );
      const enabledSkillsCount = skillList.reduce(
        (count, skill) => (skill && skill.enabled ? count + 1 : count),
        0,
      );
      const enabledMcpCount = mcpServers.reduce(
        (count, server) => (server && server.enabled ? count + 1 : count),
        0,
      );
      const modeSupported =
        hostContextSupported ||
        historyRecallSupported ||
        candidateTools.length > 0 ||
        skillList.length > 0 ||
        mcpServers.length > 0;
      const totalCapCount =
        (hostContextSupported ? 1 : 0) +
        (historyRecallSupported ? 1 : 0) +
        candidateTools.length +
        skillList.length +
        mcpServers.length;
      const enabledCapCount =
        (hostContextSupported && hostContextEnabled ? 1 : 0) +
        (historyRecallSupported && historyRecallEnabled ? 1 : 0) +
        enabledToolsCount +
        enabledSkillsCount +
        enabledMcpCount;
      const hasDisabledCandidateTool = enabledToolsCount < candidateTools.length;
      const hasDisabledSkill =
        classPolicies.skills === false || skillList.some((skill) => skill && skill.enabled === false);
      const hasDisabledMcp =
        classPolicies.mcp === false ||
        mcpServers.some((server) => server && server.disabledReason === 'session-disabled');
      const hasPartialSelection =
        globalEnabled &&
        modeSupported &&
        sessionBridgeEnabled &&
        ((hostContextSupported && !hostContextEnabled) ||
          (historyRecallSupported && !historyRecallEnabled) ||
          hasDisabledCandidateTool ||
          hasDisabledSkill ||
          hasDisabledMcp);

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
      const hasSessionOverrides =
        typeof sessionMeta?.hasSessionOverrides === 'boolean'
          ? sessionMeta.hasSessionOverrides
          : !sessionBridgeEnabled ||
            !hostContextEnabled ||
            !historyRecallEnabled ||
            !toolsEnabled ||
            disabledTools.length > 0 ||
            disabledSkills.length > 0 ||
            disabledMcpServers.length > 0 ||
            Object.keys(classOverrides).length > 0;
      const resetDisabled = toggleDisabled || !hasSessionOverrides;

      const handleToggleChange = (nextEnabled) => {
        if (toggleDisabled || !sessionBridgeStore || !sessionId) return;
        void sessionBridgeStore.updateSession(
          sessionId,
          { enabled: Boolean(nextEnabled) },
          currentSessionState,
        );
      };

      const handleResetDefaults = () => {
        if (resetDisabled || !sessionBridgeStore || !sessionId) return;
        void sessionBridgeStore.updateSession(
          sessionId,
          { reset: true },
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

      const handleHistoryRecallToggle = (nextHistoryRecall) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        void sessionBridgeStore.updateSession(
          sessionId,
          { historyRecall: Boolean(nextHistoryRecall) },
          currentSessionState,
        );
      };

      const handleContextGroupToggle = (nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const patch = {};
        if (hostContextSupported) patch.hostContext = Boolean(nextChecked);
        if (historyRecallSupported) patch.historyRecall = Boolean(nextChecked);
        if (Object.keys(patch).length === 0) return;
        void sessionBridgeStore.updateSession(sessionId, patch, currentSessionState);
      };

      const handleClassToggle = (classId, nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const nextOverrides = { ...classOverrides, [classId]: Boolean(nextChecked) };
        void sessionBridgeStore.updateSession(
          sessionId,
          { classOverrides: nextOverrides },
          currentSessionState,
        );
      };

      const handleSkillToggle = (skillName, nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const nextSet = new Set(disabledSkills);
        if (nextChecked) nextSet.delete(skillName);
        else nextSet.add(skillName);
        void sessionBridgeStore.updateSession(
          sessionId,
          { disabledSkills: Array.from(nextSet) },
          currentSessionState,
        );
      };

      const handleSkillGroupToggle = (group, nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const nextSet = new Set(disabledSkills);
        for (const skill of Array.isArray(group?.skills) ? group.skills : []) {
          if (nextChecked) nextSet.delete(skill.name);
          else nextSet.add(skill.name);
        }
        void sessionBridgeStore.updateSession(
          sessionId,
          { disabledSkills: Array.from(nextSet) },
          currentSessionState,
        );
      };

      const handleMcpServerToggle = (serverName, nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const nextSet = new Set(disabledMcpServers);
        if (nextChecked) nextSet.delete(serverName);
        else nextSet.add(serverName);
        void sessionBridgeStore.updateSession(
          sessionId,
          { disabledMcpServers: Array.from(nextSet) },
          currentSessionState,
        );
      };

      const handleToolToggle = (toolName, nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        if (!toolsEnabled) {
          if (!nextChecked) return;
          const nextDisabled = candidateTools
            .map((tool) => tool.name)
            .filter((name) => name !== toolName);
          void sessionBridgeStore.updateSession(
            sessionId,
            { tools: true, disabledTools: nextDisabled },
            currentSessionState,
          );
          return;
        }
        const nextSet = new Set(disabledTools);
        if (nextChecked) nextSet.delete(toolName);
        else nextSet.add(toolName);
        void sessionBridgeStore.updateSession(
          sessionId,
          { disabledTools: Array.from(nextSet) },
          currentSessionState,
        );
      };

      const handleToolsMasterToggle = (nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        if (nextChecked) {
          const allDisabled =
            candidateTools.length > 0 &&
            candidateTools.every((tool) => disabledToolSet.has(tool.name));
          void sessionBridgeStore.updateSession(
            sessionId,
            allDisabled ? { tools: true, disabledTools: [] } : { tools: true },
            currentSessionState,
          );
          return;
        }
        void sessionBridgeStore.updateSession(
          sessionId,
          { tools: false },
          currentSessionState,
        );
      };

      const handleToolGroupToggle = (groupTools, nextChecked) => {
        if (itemsDisabled || !sessionBridgeStore || !sessionId) return;
        const groupNames = new Set(groupTools.map((tool) => tool.name));
        if (!toolsEnabled) {
          if (!nextChecked) return;
          const nextDisabled = candidateTools
            .map((tool) => tool.name)
            .filter((name) => !groupNames.has(name));
          void sessionBridgeStore.updateSession(
            sessionId,
            { tools: true, disabledTools: nextDisabled },
            currentSessionState,
          );
          return;
        }
        let nextDisabled = disabledTools;
        if (nextChecked) {
          nextDisabled = disabledTools.filter((name) => !groupNames.has(name));
        } else {
          const nextSet = new Set(disabledTools);
          for (const name of groupNames) nextSet.add(name);
          nextDisabled = Array.from(nextSet);
        }
        void sessionBridgeStore.updateSession(
          sessionId,
          { disabledTools: nextDisabled },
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
      const renderToolRow = (tool, { checked, disabled, onToggle }) => {
        const tagKey = tool.tag ? `menu.officialToolTag.${tool.tag}` : '';
        const translatedTag = tagKey ? translate(tagKey) : '';
        const tagLabel =
          translatedTag && translatedTag !== tagKey ? translatedTag : tool.tag || '';
        return h(
          'div',
          {
            key: tool.name,
            className: 'dsh-host-bridge-cap-item',
            'data-dsh-bridge-tool': tool.name,
            'data-disabled': String(disabled),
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
              tagLabel
                ? h(
                    'span',
                    {
                      className: 'dsh-host-bridge-cap-tag',
                      'data-tone': 'subtle',
                      'data-dsh-bridge-tool-tag': tool.tag,
                    },
                    tagLabel,
                  )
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
            { className: 'dsh-host-bridge-cap-switch', 'data-size': 'xs' },
            h(SwitchControl, {
              checked,
              disabled,
              label: translate('menu.item.switchAria', { name: tool.name }),
              onChange: onToggle,
            }),
          ),
        );
      };
      const renderGroupDisclosure = (label, expanded, onToggle, extra = {}) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-host-bridge-disclosure',
            'aria-expanded': String(expanded),
            onClick: onToggle,
            ...extra,
          },
          h(
            'span',
            { className: 'dsh-host-bridge-disclosure-chevron', 'aria-hidden': 'true' },
            h(ChevronRightIcon),
          ),
          label,
        );

      const normalizedQuery = toolsQuery.trim().toLowerCase();
      const isSearching = normalizedQuery.length > 0;
      const matchesQuery = (...parts) =>
        !isSearching ||
        parts
          .filter((part) => typeof part === 'string' && part.length > 0)
          .join(' ')
          .toLowerCase()
          .includes(normalizedQuery);

      const hostContextName = translate('menu.item.hostContext.name');
      const hostInfoName = translate('menu.item.hostInfo.name');
      const historyRecallName = translate('menu.item.historyRecall.name');
      const contextGroupMatch = matchesQuery(hostContextName, translate('menu.item.hostContext.desc'));
      const showHostInfoRow =
        hostContextSupported &&
        (contextGroupMatch ||
          matchesQuery(hostInfoName, translate('menu.item.hostInfo.desc'), hostContextPreview));
      const showHistoryRecallRow =
        historyRecallSupported &&
        (contextGroupMatch ||
          matchesQuery(historyRecallName, translate('menu.item.historyRecall.desc'), 'dsh_session_history'));
      const contextTotalCount = (hostContextSupported ? 1 : 0) + (historyRecallSupported ? 1 : 0);
      const contextEnabledCount =
        (hostContextSupported && hostContextEnabled ? 1 : 0) +
        (historyRecallSupported && historyRecallEnabled ? 1 : 0);
      const hostContextExpanded = isSearching
        ? showHostInfoRow || showHistoryRecallRow
        : Boolean(expandedGroups['section:host-context']);
      const contextRows = [];
      if (showHostInfoRow) {
        contextRows.push(
          h(
            'div',
            {
              key: 'host-info',
              className: 'dsh-host-bridge-cap-item',
              'data-dsh-bridge-cap': 'hostContext',
              'data-disabled': String(itemsDisabled),
            },
            h(
              'div',
              { className: 'dsh-host-bridge-cap-body' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-top' },
                h('span', { className: 'dsh-host-bridge-cap-name' }, hostInfoName),
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-desc' },
                translate('menu.item.hostInfo.desc'),
              ),
              h(
                'div',
                { className: 'dsh-host-bridge-cap-meta' },
                renderGroupDisclosure(
                  contextPreviewOpen
                    ? translate('menu.item.hostContext.previewHide')
                    : translate('menu.item.hostContext.previewShow'),
                  contextPreviewOpen,
                  () => setContextPreviewOpen((prev) => !prev),
                  { 'data-dsh-bridge-context-preview-toggle': 'true' },
                ),
              ),
            ),
            h(
              'span',
              { className: 'dsh-host-bridge-cap-switch', 'data-size': 'xs' },
              h(SwitchControl, {
                checked: bridgeActive && hostContextEnabled,
                disabled: itemsDisabled,
                label: translate('menu.item.switchAria', { name: hostInfoName }),
                onChange: handleHostContextToggle,
              }),
            ),
          ),
        );
        if (contextPreviewOpen) {
          contextRows.push(
            h(
              'pre',
              {
                key: 'host-info-preview',
                className: 'dsh-host-bridge-context-preview',
                'data-dsh-bridge-context-preview': 'true',
              },
              hostContextPreview ||
                (loadingTools
                  ? translate('menu.tools.loading')
                  : translate('menu.item.hostContext.previewEmpty')),
            ),
          );
        }
      }
      if (showHistoryRecallRow) {
        contextRows.push(
          h(
            'div',
            {
              key: 'history-recall',
              className: 'dsh-host-bridge-cap-item',
              'data-dsh-bridge-cap': 'historyRecall',
              'data-disabled': String(itemsDisabled),
            },
            h(
              'div',
              { className: 'dsh-host-bridge-cap-body' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-top' },
                h('span', { className: 'dsh-host-bridge-cap-name' }, historyRecallName),
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-desc' },
                translate('menu.item.historyRecall.desc'),
              ),
            ),
            h(
              'span',
              { className: 'dsh-host-bridge-cap-switch', 'data-size': 'xs' },
              h(SwitchControl, {
                checked: bridgeActive && historyRecallEnabled,
                disabled: itemsDisabled,
                label: translate('menu.item.switchAria', { name: historyRecallName }),
                onChange: handleHistoryRecallToggle,
              }),
            ),
          ),
        );
      }
      const hostContextSection = contextRows.length > 0
        ? h(
            'div',
            {
              className: 'dsh-host-bridge-card dsh-host-bridge-context-card',
              'data-dsh-bridge-section': 'host-context',
            },
            h(
              'div',
              { className: 'dsh-host-bridge-section-head' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-body' },
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-top' },
                  h('span', { className: 'dsh-host-bridge-section-title' }, hostContextName),
                  h(
                    'span',
                    { className: 'dsh-host-bridge-cap-tag' },
                    translate('menu.class.ratio', {
                      enabled: contextEnabledCount,
                      total: contextTotalCount,
                    }),
                  ),
                ),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-desc' },
                  translate('menu.item.hostContext.desc'),
                ),
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-meta' },
                  renderGroupDisclosure(
                    hostContextExpanded
                      ? translate('menu.item.hostContext.optionsHide')
                      : translate('menu.item.hostContext.optionsShow'),
                    hostContextExpanded,
                    () =>
                      setExpandedGroups((prev) => ({
                        ...prev,
                        'section:host-context': !prev['section:host-context'],
                      })),
                    { 'data-dsh-bridge-section-toggle': 'host-context' },
                  ),
                ),
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-switch', 'data-size': 'sm' },
                h(SwitchControl, {
                  checked: bridgeActive && contextEnabledCount > 0,
                  disabled: itemsDisabled || contextTotalCount === 0,
                  label: translate('menu.item.switchAria', { name: hostContextName }),
                  onChange: handleContextGroupToggle,
                }),
              ),
            ),
            hostContextExpanded
              ? h('div', { className: 'dsh-host-bridge-card-items' }, ...contextRows)
              : null,
          )
        : null;

      const sectionCards = [];

      // Skills first: provider-native skill delivery, grouped by the DSH skill
      // provider. Sources remain per-skill metadata instead of a second grouping axis.
      const filteredSkillGroups = isSearching
        ? skillGroups
            .map((group) => {
              const groupMatch = matchesQuery(group.label, group.id);
              const matchedSkills = Array.isArray(group.skills)
                ? groupMatch
                  ? group.skills
                  : group.skills.filter((skill) =>
                      matchesQuery(skill.name, skill.description, skill.source),
                    )
                : [];
              if (!groupMatch && matchedSkills.length === 0) return null;
              return { ...group, skills: matchedSkills };
            })
            .filter(Boolean)
        : skillGroups;
      const showSkillsCard =
        !isSearching ||
        matchesQuery(translate('menu.section.skills'), translate('menu.skills.desc')) ||
        filteredSkillGroups.length > 0;
      const skillItems = [];
      for (const group of filteredSkillGroups) {
        const groupKey = `skills:${group.id}`;
        const expanded = isSearching ? group.skills.length > 0 : Boolean(expandedGroups[groupKey]);
        const label = group.label;
        const groupChecked = skillsClassEnabled && group.enabledCount > 0;
        skillItems.push(
          h(
            'div',
            {
              key: groupKey,
              className: 'dsh-host-bridge-cap-item',
              'data-dsh-bridge-skill-group': group.id,
              'data-disabled': String(itemsDisabled || !skillsClassEnabled),
            },
            h(
              'div',
              { className: 'dsh-host-bridge-cap-body' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-top' },
                h('span', { className: 'dsh-host-bridge-cap-name', title: group.label }, label),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-tag', 'data-tone': 'subtle' },
                  translate('menu.class.skillCount', {
                    enabled: group.enabledCount,
                    total: group.total,
                  }),
                ),
              ),
              group.skills.length > 0
                ? h(
                    'div',
                    { className: 'dsh-host-bridge-cap-meta' },
                    renderGroupDisclosure(
                      expanded
                        ? translate('menu.class.skillsHide')
                        : translate('menu.class.skillsShow', { count: group.skills.length }),
                      expanded,
                      () =>
                        setExpandedGroups((prev) => ({
                          ...prev,
                          [groupKey]: !prev[groupKey],
                        })),
                      { 'data-dsh-bridge-group-toggle': 'true' },
                    ),
                  )
                : null,
            ),
            h(
              'span',
              { className: 'dsh-host-bridge-cap-switch', 'data-size': 'xs' },
              h(SwitchControl, {
                checked: groupChecked,
                disabled: itemsDisabled || !skillsClassEnabled || group.total === 0,
                label: translate('menu.item.switchAria', { name: label }),
                onChange: (next) => handleSkillGroupToggle(group, next),
              }),
            ),
          ),
        );
        if (!expanded || !Array.isArray(group.skills)) continue;
        skillItems.push(
          h(
            'div',
            {
              key: `${groupKey}:list`,
              className: 'dsh-host-bridge-skill-list',
              'data-dsh-bridge-skill-list': group.id,
            },
            ...group.skills.map((skill) => {
              const skillEnabled = skillsClassEnabled && !disabledSkillSet.has(skill.name);
              return h(
                'div',
                {
                  key: `${group.id}:${skill.name}`,
                  className: 'dsh-host-bridge-cap-item dsh-host-bridge-skill-item',
                  'data-dsh-bridge-skill': skill.name,
                  'data-disabled': String(itemsDisabled || !skillsClassEnabled),
                },
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-body' },
                  h(
                    'div',
                    { className: 'dsh-host-bridge-cap-top' },
                    h('span', { className: 'dsh-host-bridge-cap-name', 'data-mono': 'true' }, skill.name),
                    skill.source
                      ? h(
                          'span',
                          { className: 'dsh-host-bridge-cap-tag', 'data-tone': 'subtle' },
                          skill.source,
                        )
                      : null,
                  ),
                  skill.description
                    ? h(
                        'span',
                        { className: 'dsh-host-bridge-cap-desc', title: skill.description },
                        skill.description,
                      )
                    : null,
                ),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-switch', 'data-size': 'xs' },
                  h(SwitchControl, {
                    checked: skillEnabled,
                    disabled: itemsDisabled || !skillsClassEnabled,
                    label: translate('menu.item.switchAria', { name: skill.name }),
                    onChange: (next) => handleSkillToggle(skill.name, next),
                  }),
                ),
              );
            }),
          ),
        );
      }
      const skillsSectionExpanded = isSearching
        ? filteredSkillGroups.length > 0
        : Boolean(expandedGroups['section:skills']);
      if (showSkillsCard) {
        sectionCards.push(
        h(
          'div',
          { key: 'skills-card', className: 'dsh-host-bridge-card' },
          h(
            'div',
            { key: 'skills-head', className: 'dsh-host-bridge-section-head', 'data-dsh-bridge-section': 'skills' },
            h(
              'div',
              { className: 'dsh-host-bridge-cap-body' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-top' },
                h('span', { className: 'dsh-host-bridge-section-title' }, translate('menu.section.skills')),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-tag' },
                  translate('menu.class.ratio', {
                    enabled: enabledSkillsCount,
                    total: skillList.length,
                  }),
                ),
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-desc' },
                translate(nativeSkills ? 'menu.skills.desc' : supportsMcpServers ? 'menu.skills.tool' : 'menu.skills.unsupported'),
              ),
              filteredSkillGroups.length > 0
                ? h(
                    'div',
                    { className: 'dsh-host-bridge-cap-meta' },
                    renderGroupDisclosure(
                      skillsSectionExpanded
                        ? translate('menu.skills.groupsHide')
                        : translate('menu.skills.groupsShow'),
                      skillsSectionExpanded,
                      () =>
                        setExpandedGroups((prev) => ({
                          ...prev,
                          'section:skills': !prev['section:skills'],
                        })),
                      { 'data-dsh-bridge-section-toggle': 'skills' },
                    ),
                  )
                : null,
            ),
            h(
              'span',
              { className: 'dsh-host-bridge-cap-switch', 'data-size': 'sm' },
              h(SwitchControl, {
                checked: bridgeActive && skillsClassEnabled && skillList.length > 0,
                disabled: itemsDisabled || skillList.length === 0 || !supportsSkills,
                label: translate('menu.item.switchAria', { name: translate('menu.section.skills') }),
                onChange: (next) => handleClassToggle('skills', next),
              }),
            ),
          ),
          filteredSkillGroups.length === 0
            ? h(
                'div',
                { className: 'dsh-host-bridge-card-items' },
                h('p', { key: 'skills-empty', className: 'dsh-host-bridge-empty' }, translate('menu.skills.empty')),
              )
            : skillsSectionExpanded
              ? h('div', { className: 'dsh-host-bridge-card-items' }, ...skillItems)
              : null,
        ),
        );
      }

      // MCP: server-level native delivery. The provider's MCP client connects
      // directly; the bridge does not tunnel MCP tools through dsh_host.
      const filteredMcpServers = isSearching
        ? mcpServers
            .map((server) => {
              const serverTools = Array.isArray(server.tools) ? server.tools : [];
              const serverMatch = matchesQuery(
                server.name,
                server.transport,
                server.status,
                server.disabledReason,
              );
              const matchedTools = serverMatch
                ? serverTools
                : serverTools.filter((tool) =>
                    matchesQuery(tool.name, tool.fullName, tool.description),
                  );
              if (!serverMatch && matchedTools.length === 0) return null;
              return { ...server, tools: matchedTools, _matchedToolHit: !serverMatch && matchedTools.length > 0 };
            })
            .filter(Boolean)
        : mcpServers;
      const showMcpCard =
        !isSearching ||
        matchesQuery(translate('menu.section.mcp'), translate('menu.mcp.desc')) ||
        filteredMcpServers.length > 0;
      const mcpItems = [];
      for (const server of filteredMcpServers) {
        const reason = typeof server.disabledReason === 'string' ? server.disabledReason : null;
        const serverTools = Array.isArray(server.tools) ? server.tools : [];
        const serverCount =
          typeof server.toolCount === 'number' ? server.toolCount : serverTools.length;
        const serverKey = `mcp:${server.name}`;
        const serverExpanded = isSearching
          ? Boolean(server._matchedToolHit || expandedGroups[serverKey])
          : Boolean(expandedGroups[serverKey]);
        const canExpand = serverTools.length > 0 || serverCount > 0;
        const switchDisabled =
          itemsDisabled ||
          !mcpClassEnabled ||
          !supportsMcpServers ||
          reason === 'class-off' ||
          reason === 'driver-unsupported' ||
          reason === 'plan-mode' ||
          reason === 'server-disabled' ||
          reason === 'policy-excluded' ||
          reason === 'credential-managed' ||
          reason === 'unsupported';
        const statusText = reason
          ? translate(`menu.mcp.reason.${reason}`)
          : typeof server.status === 'string'
            ? server.status
            : '';
        const statusTone = reason
          ? 'warn'
          : typeof server.status === 'string' && server.status.toLowerCase() === 'connected'
            ? 'ok'
            : 'idle';
        mcpItems.push(
          h(
            'div',
            {
              key: `mcp:${server.name}`,
              className: 'dsh-host-bridge-cap-item',
              'data-dsh-bridge-mcp-server': server.name,
              'data-disabled': String(itemsDisabled || !mcpClassEnabled),
            },
            h(
              'div',
              { className: 'dsh-host-bridge-cap-body' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-top' },
                h('span', { className: 'dsh-host-bridge-cap-name', title: server.name }, server.name),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-tag', 'data-tone': 'subtle' },
                  server.transport === 'streamable-http' ? 'HTTP' : 'stdio',
                ),
                serverCount > 0
                  ? h(
                      'span',
                      { className: 'dsh-host-bridge-cap-tag', 'data-tone': 'subtle' },
                      translate('menu.mcp.toolCount', { count: serverCount }),
                    )
                  : null,
              ),
              h(
                'div',
                { className: 'dsh-host-bridge-cap-meta' },
                h(
                  'span',
                  { className: 'dsh-host-bridge-status' },
                  h('span', {
                    className: 'dsh-host-bridge-status-dot',
                    'data-state': statusTone,
                    'aria-hidden': 'true',
                  }),
                  h(
                    'span',
                    { className: 'dsh-host-bridge-status-text' },
                    statusText || translate('menu.mcp.serverDesc'),
                  ),
                ),
                canExpand
                  ? h(
                      React.Fragment,
                      null,
                      h('span', { className: 'dsh-host-bridge-meta-sep', 'aria-hidden': 'true' }, '·'),
                      renderGroupDisclosure(
                        serverExpanded
                          ? translate('menu.mcp.interfacesHide')
                          : translate('menu.mcp.interfacesShow'),
                        serverExpanded,
                        () =>
                          setExpandedGroups((prev) => ({
                            ...prev,
                            [serverKey]: !prev[serverKey],
                          })),
                        { 'data-dsh-bridge-mcp-toggle': 'true' },
                      ),
                    )
                  : null,
              ),
            ),
            h(
              'span',
              { className: 'dsh-host-bridge-cap-switch', 'data-size': 'xs' },
              h(SwitchControl, {
                checked: mcpClassEnabled && !disabledMcpSet.has(server.name) && server.enabled,
                disabled: switchDisabled,
                label: translate('menu.item.switchAria', { name: server.name }),
                onChange: (next) => handleMcpServerToggle(server.name, next),
              }),
            ),
          ),
        );
        if (!serverExpanded || !canExpand) continue;
        if (serverTools.length === 0) {
          mcpItems.push(
            h(
              'p',
              { key: `${serverKey}:empty`, className: 'dsh-host-bridge-empty' },
              translate('menu.mcp.interfacesEmpty'),
            ),
          );
          continue;
        }
        mcpItems.push(
          h(
            'div',
            {
              key: `${serverKey}:tools`,
              className: 'dsh-host-bridge-skill-list',
              'data-dsh-bridge-mcp-tool-list': server.name,
            },
            ...serverTools.map((tool) =>
              h(
                'div',
                {
                  key: `${server.name}:${tool.name}`,
                  className: 'dsh-host-bridge-cap-item dsh-host-bridge-mcp-tool-item',
                  'data-readonly': 'true',
                  'data-dsh-bridge-mcp-tool': `${server.name}:${tool.name}`,
                },
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-body' },
                  h(
                    'div',
                    { className: 'dsh-host-bridge-cap-top' },
                    h(
                      'span',
                      { className: 'dsh-host-bridge-cap-name', 'data-mono': 'true', title: tool.fullName || tool.name },
                      tool.name,
                    ),
                  ),
                  tool.description
                    ? h(
                        'span',
                        { className: 'dsh-host-bridge-cap-desc', title: tool.description },
                        tool.description,
                      )
                    : null,
                ),
              ),
            ),
          ),
        );
      }
      const mcpSectionExpanded = isSearching
        ? filteredMcpServers.length > 0
        : Boolean(expandedGroups['section:mcp']);
      if (showMcpCard) {
        sectionCards.push(
        h(
          'div',
          { key: 'mcp-card', className: 'dsh-host-bridge-card' },
          h(
            'div',
            { key: 'mcp-head', className: 'dsh-host-bridge-section-head', 'data-dsh-bridge-section': 'mcp' },
            h(
              'div',
              { className: 'dsh-host-bridge-cap-body' },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-top' },
                h('span', { className: 'dsh-host-bridge-section-title' }, translate('menu.section.mcp')),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-tag' },
                  mcpServers.length === 0
                    ? translate('menu.class.unconfigured')
                    : translate('menu.class.mcpCount', {
                        enabled: enabledMcpCount,
                        total: mcpServers.length,
                      }),
                ),
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-desc' },
                translate(mcpServers.length === 0 ? 'menu.mcp.empty' : 'menu.mcp.desc'),
              ),
              mcpItems.length > 0
                ? h(
                    'div',
                    { className: 'dsh-host-bridge-cap-meta' },
                    renderGroupDisclosure(
                      mcpSectionExpanded
                        ? translate('menu.mcp.serversHide')
                        : translate('menu.mcp.serversShow'),
                      mcpSectionExpanded,
                      () =>
                        setExpandedGroups((prev) => ({
                          ...prev,
                          'section:mcp': !prev['section:mcp'],
                        })),
                      { 'data-dsh-bridge-section-toggle': 'mcp' },
                    ),
                  )
                : null,
            ),
            h(
              'span',
              { className: 'dsh-host-bridge-cap-switch', 'data-size': 'sm' },
              h(SwitchControl, {
                checked:
                  bridgeActive &&
                  mcpClassEnabled &&
                  supportsMcpServers &&
                  mcpServers.length > 0,
                disabled: itemsDisabled || sessionMeta?.planMode || mcpServers.length === 0 || !supportsMcpServers,
                label: translate('menu.item.switchAria', { name: translate('menu.section.mcp') }),
                onChange: (next) => handleClassToggle('mcp', next),
              }),
            ),
          ),
          mcpSectionExpanded && mcpItems.length > 0
            ? h('div', { className: 'dsh-host-bridge-card-items' }, ...mcpItems)
            : null,
        ),
        );
      }

      // Host tools are grouped inside a collapsible Tools card (Official tools + User plugin tools).
      // DSH registration order is preserved inside each section.
      const toolsCardHeaderMatch = matchesQuery(
        translate('menu.section.tools'),
        translate('menu.tools.flatDesc'),
      );
      const visibleTools = isSearching && !toolsCardHeaderMatch
        ? candidateTools.filter((tool) => {
            const tagKey = tool.tag ? `menu.officialToolTag.${tool.tag}` : '';
            const translatedTag = tagKey ? translate(tagKey) : '';
            return matchesQuery(tool.name, tool.description, tool.tag, translatedTag);
          })
        : candidateTools;
      const visibleToolGroups = [
        {
          key: 'official',
          titleKey: 'menu.section.officialTools',
          descKey: 'menu.tools.officialDesc',
          tools: visibleTools.filter((tool) => Boolean(tool.tag)),
        },
        {
          key: 'user',
          titleKey: 'menu.section.userTools',
          descKey: 'menu.tools.userDesc',
          tools: visibleTools.filter((tool) => !tool.tag),
        },
      ].filter((group) => group.tools.length > 0);

      const toolsSectionExpanded = isSearching
        ? visibleToolGroups.length > 0
        : Boolean(expandedGroups['section:tools']);
      const showToolsCard =
        !isSearching ||
        toolsCardHeaderMatch ||
        visibleToolGroups.length > 0;
      const toolCardChildren = [];
      if (!isSearching && candidateTools.length === 0) {
        toolCardChildren.push(
          h(
            'p',
            { key: 'tools-empty', className: 'dsh-host-bridge-empty' },
            translate('menu.tools.empty'),
          ),
        );
      } else {
        for (const group of visibleToolGroups) {
          const title = translate(group.titleKey);
          const groupKey = `tools:${group.key}`;
          const expanded = isSearching && !toolsCardHeaderMatch ? true : Boolean(expandedGroups[groupKey]);
          const enabledCount = group.tools.reduce(
            (count, tool) => count + (toolsEnabled && !disabledToolSet.has(tool.name) ? 1 : 0),
            0,
          );
          toolCardChildren.push(
            h(
              'div',
              {
                key: `${groupKey}:head`,
                className: 'dsh-host-bridge-section-head',
                'data-sub': 'true',
                'data-dsh-bridge-section': group.key === 'official' ? 'official-tools' : 'user-tools',
              },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-body' },
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-top' },
                  h('span', { className: 'dsh-host-bridge-section-title' }, title),
                  h(
                    'span',
                    { className: 'dsh-host-bridge-cap-tag' },
                    translate('menu.class.ratio', {
                      enabled: enabledCount,
                      total: group.tools.length,
                    }),
                  ),
                ),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-desc' },
                  translate(group.descKey),
                ),
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-meta' },
                  renderGroupDisclosure(
                    expanded ? translate('menu.group.hide') : translate('menu.group.show'),
                    expanded,
                    () =>
                      setExpandedGroups((prev) => ({
                        ...prev,
                        [groupKey]: !prev[groupKey],
                      })),
                    { 'data-dsh-bridge-tools-toggle': group.key },
                  )
                ),
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-switch', 'data-size': 'sm' },
                h(SwitchControl, {
                  checked: bridgeActive && group.tools.length > 0 && enabledCount > 0,
                  disabled: itemsDisabled || group.tools.length === 0,
                  label: translate('menu.item.switchAria', { name: title }),
                  onChange: (next) => handleToolGroupToggle(group.tools, next),
                }),
              ),
            ),
          );
          if (!expanded) continue;
          toolCardChildren.push(
            h(
              'div',
              {
                key: `${groupKey}:list`,
                className: 'dsh-host-bridge-cap-list',
                'data-dsh-bridge-tool-list': group.key,
              },
              ...group.tools.map((tool) =>
                renderToolRow(tool, {
                  checked: toolsEnabled && !disabledToolSet.has(tool.name),
                  disabled: itemsDisabled,
                  onToggle: (next) => handleToolToggle(tool.name, next),
                }),
              ),
            ),
          );
        }
      }
      if (showToolsCard) {
        sectionCards.push(
          h(
            'div',
            { key: 'tools-card', className: 'dsh-host-bridge-card' },
            h(
              'div',
              {
                key: 'tools-head',
                className: 'dsh-host-bridge-section-head',
                'data-dsh-bridge-section': 'tools',
              },
              h(
                'div',
                { className: 'dsh-host-bridge-cap-body' },
                h(
                  'div',
                  { className: 'dsh-host-bridge-cap-top' },
                  h('span', { className: 'dsh-host-bridge-section-title' }, translate('menu.section.tools')),
                  h(
                    'span',
                    { className: 'dsh-host-bridge-cap-tag' },
                    translate('menu.class.ratio', {
                      enabled: enabledToolsCount,
                      total: candidateTools.length,
                    }),
                  ),
                ),
                h(
                  'span',
                  { className: 'dsh-host-bridge-cap-desc' },
                  translate('menu.tools.flatDesc'),
                ),
                visibleToolGroups.length > 0
                  ? h(
                      'div',
                      { className: 'dsh-host-bridge-cap-meta' },
                      renderGroupDisclosure(
                        toolsSectionExpanded
                          ? translate('menu.skills.groupsHide')
                          : translate('menu.skills.groupsShow'),
                        toolsSectionExpanded,
                        () =>
                          setExpandedGroups((prev) => ({
                            ...prev,
                            'section:tools': !prev['section:tools'],
                          })),
                        { 'data-dsh-bridge-section-toggle': 'tools' },
                      ),
                    )
                  : null,
              ),
              h(
                'span',
                { className: 'dsh-host-bridge-cap-switch', 'data-size': 'sm' },
                h(SwitchControl, {
                  checked: bridgeActive && candidateTools.length > 0 && enabledToolsCount > 0,
                  disabled: itemsDisabled || candidateTools.length === 0,
                  label: translate('menu.item.switchAria', { name: translate('menu.section.tools') }),
                  onChange: (next) => handleToolsMasterToggle(next),
                }),
              ),
            ),
            candidateTools.length === 0
              ? h(
                  'div',
                  { className: 'dsh-host-bridge-card-items' },
                  h('p', { key: 'tools-empty', className: 'dsh-host-bridge-empty' }, translate('menu.tools.empty')),
                )
              : toolsSectionExpanded && toolCardChildren.length > 0
                ? h('div', { className: 'dsh-host-bridge-card-items' }, ...toolCardChildren)
                : null,
          ),
        );
      }

      const showGlobalSearch = globalEnabled && presetId !== 'minimal';
      const hasAnySearchResult = Boolean(hostContextSection) || sectionCards.length > 0;

      const capabilitySection = sectionCards.length > 0
        ? h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'dsh-host-bridge-class-list', 'data-dsh-bridge-class-list': 'true' },
              ...sectionCards,
            ),
          )
        : null;

      const popoverBody = h(
        'div',
        {
          className: 'dsh-host-bridge-popover',
          'data-dsh-host-bridge-popover': 'true',
          onClick: (event) => event.stopPropagation(),
        },
        h(
          'div',
          { className: 'dsh-host-bridge-popover-top' },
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
            h(
              'span',
              { className: 'dsh-host-bridge-popover-header-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-host-bridge-reset-btn',
                  'data-dsh-bridge-reset': 'true',
                  title: translate('menu.action.resetTitle'),
                  disabled: resetDisabled,
                  onClick: handleResetDefaults,
                },
                translate('menu.action.reset'),
              ),
              h(SwitchControl, {
                checked: bridgeActive,
                disabled: toggleDisabled,
                label: translate('menu.toggle.label'),
                onChange: handleToggleChange,
              }),
            ),
          ),
          showGlobalSearch
            ? h(
                'div',
                { key: 'tools-search', className: 'dsh-host-bridge-tool-search-row' },
                h(
                  'div',
                  { className: 'dsh-host-bridge-tool-search-wrap' },
                  h(
                    'span',
                    { className: 'dsh-host-bridge-tool-search-icon', 'aria-hidden': 'true' },
                    h(SearchIcon),
                  ),
                  h('input', {
                    type: 'search',
                    className: 'dsh-host-bridge-tool-search',
                    placeholder: translate('menu.tools.searchPlaceholder'),
                    value: toolsQuery,
                    'data-dsh-bridge-tools-search': 'true',
                    onChange: (event) => setToolsQuery(event.target.value),
                  }),
                ),
              )
            : null,
        ),
        h(
          'div',
          { className: 'dsh-host-bridge-popover-scroll' },
          !globalEnabled
            ? h('p', { className: 'dsh-host-bridge-empty' }, translate('menu.toggle.desc.global_off', params))
            : presetId === 'minimal'
              ? h('p', { className: 'dsh-host-bridge-empty' }, translate('menu.toggle.desc.minimal', params))
              : isSearching && !hasAnySearchResult
                ? h('p', { key: 'search-empty', className: 'dsh-host-bridge-empty' }, translate('menu.tools.searchEmpty'))
                : h(
                    React.Fragment,
                    null,
                    hostContextSection,
                    capabilitySection,
                  ),
        ),
        h(
          'div',
          { className: 'dsh-host-bridge-popover-footer' },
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
