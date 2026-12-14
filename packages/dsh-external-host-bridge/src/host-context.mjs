/**
 * Builds the concise, incremental `<dsh-host-environment>` prompt block for external
 * coding agents running inside DeepSeek Harness (DSH).
 *
 * Design rules:
 * - Never repeat cwd, OS, Git, CLAUDE.md, or AGENTS.md (external CLIs read those natively).
 * - Never dump guidance for excluded local coding tools (`read`, `write`, `bash`, etc.).
 * - Return empty string in `minimal` preset so minimal stays clean.
 * - Include: host identity, tool division of labor, dynamic host facts (DSH_HOME,
 *   active profile, permission, planMode, Web GUI URL), non-default Preset persona,
 *   non-basic plugin prompt sections, and available DSH skills (including `dsh-doc`).
 */

import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION, renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import { normalizeMcpServerName, parseMcpServerName } from './tool-filter.mjs';

/**
 * DSH system prompt sections that duplicate external CLI built-ins or generic harness
 * boilerplate and should NOT be forwarded into `<dsh-host-environment>`.
 */
const SKIPPED_SECTION_NAMES = new Set([
  'harness:identity',
  'plan:policy',
  'tools:ptc-only',
  'tools:sdk',
  'context:file-reference',
  'ui:deliverable-file-references',
  'structured-output',
  'agent:instructions',
  'time:context',
  'harness:source',
  'app:web-surface',
  'tool:bash',
  'tool:pwsh',
  'tool:read',
  'tool:write',
  'tool:edit',
  'tool:apply_patch',
  'tool:glob',
  'tool:grep',
  'tool:jobs',
  'tool:pty',
  'tool:pty-panel',
  'tool:todo',
  'tool:web_search',
  'tool:web_fetch',
]);

const GENERIC_PERSONA_PATTERNS = [
  /^You are a coding agent powered by the .+ model\.?$/i,
  /^You are a helpful software engineer assistant\.?$/i,
  /^You are an AI agent powered by DeepSeek Harness\.?$/i,
];

function isDefaultGenericPersona(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  return GENERIC_PERSONA_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function collectBridgedMcpServers(bridgedDshNames) {
  const servers = new Set();
  for (const name of bridgedDshNames) {
    const serverName = parseMcpServerName(name);
    if (serverName) {
      servers.add(normalizeMcpServerName(serverName));
    }
  }
  return servers;
}

function shouldSkipSection(name, bridgedDshNames, bridgedMcpServers, nativeMcpServers) {
  if (!name || SKIPPED_SECTION_NAMES.has(name)) return true;
  if (name === PERSONA_PREFIX_SECTION || name === PERSONA_SUFFIX_SECTION) return true;
  if (name === 'mcp-resource-servers') {
    return bridgedMcpServers.size === 0;
  }
  if (name.startsWith('mcp:')) {
    const serverKey = normalizeMcpServerName(name.slice('mcp:'.length));
    if (!serverKey) return true;
    if (nativeMcpServers.has(serverKey) && !bridgedMcpServers.has(serverKey)) return true;
    if (bridgedMcpServers.size === 0 || !bridgedMcpServers.has(serverKey)) return true;
    return false;
  }
  if (name.startsWith('tool:')) {
    const toolKey = name.slice('tool:'.length);
    // Keep tool-specific sections only if that tool (or a matching prefix like `schedule_` / `goal_`) is bridged.
    if (bridgedDshNames.size === 0) return true;
    const normalizedKey = toolKey.replace(/-/g, '_');
    const headToken = normalizedKey.split('_')[0];
    if (bridgedDshNames.has(toolKey) || bridgedDshNames.has(normalizedKey)) return false;
    for (const bridged of bridgedDshNames) {
      if (
        bridged === toolKey ||
        bridged === normalizedKey ||
        bridged.startsWith(`${toolKey}_`) ||
        bridged.startsWith(`${normalizedKey}_`) ||
        bridged.endsWith(`_${toolKey}`) ||
        bridged.endsWith(`_${normalizedKey}`) ||
        (normalizedKey.includes('_') && headToken.length >= 4 && bridged.startsWith(`${headToken}_`))
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function truncateText(text, maxChars) {
  const trimmed = String(text || '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n...(truncated)`;
}

/**
 * Extract non-default preset persona and non-basic plugin prompt sections from
 * `ctx.systemPrompt.assemble(...)` without leaking excluded tool docs.
 *
 * @param {any} hostCtx
 * @param {any} parentAgent
 * @param {any} toolSet
 * @param {Set<string>} bridgedDshNames
 * @param {Set<string>} nativeMcpServers
 * @param {AbortSignal} signal
 */
async function collectPresetAndPluginGuidance(hostCtx, parentAgent, toolSet, bridgedDshNames, nativeMcpServers, signal) {
  const systemPrompt = hostCtx.get?.('systemPrompt');
  if (!systemPrompt || typeof systemPrompt.assemble !== 'function') {
    return { personaParts: [], extraSections: [] };
  }
  try {
    const modelSelection = parentAgent.model?.current?.();
    const assembly = await systemPrompt.assemble({
      scope: parentAgent,
      agent: parentAgent,
      session: parentAgent.session,
      signal,
      ...(modelSelection ? { modelSelection } : {}),
      ...(toolSet ? { toolSet } : {}),
    });
    const bridgedMcpServers = collectBridgedMcpServers(bridgedDshNames);
    const personaParts = [];
    const extraSections = [];
    for (const section of assembly?.sections || []) {
      if (!section || typeof section.text !== 'string' || !section.text.trim()) continue;
      let rendered = section.text;
      try {
        rendered = renderPrompt({ sections: [section], variables: assembly.variables || {} });
      } catch {
        rendered = section.text;
      }
      const trimmed = rendered.trim();
      if (!trimmed) continue;
      if (section.name === PERSONA_PREFIX_SECTION || section.name === PERSONA_SUFFIX_SECTION) {
        if (!isDefaultGenericPersona(trimmed)) {
          personaParts.push(truncateText(trimmed, 1500));
        }
        continue;
      }
      if (!shouldSkipSection(section.name, bridgedDshNames, bridgedMcpServers, nativeMcpServers)) {
        extraSections.push({
          name: section.name,
          text: truncateText(trimmed, 1200),
        });
      }
    }
    return { personaParts, extraSections };
  } catch {
    return { personaParts: [], extraSections: [] };
  }
}

/**
 * Collect available model-invocable DSH skills visible to `parentAgent`.
 * @param {any} hostCtx
 * @param {any} parentAgent
 * @param {string} cwd
 * @param {Set<string>} nativeSkillNames
 * @param {AbortSignal} signal
 */
async function collectVisibleSkills(hostCtx, parentAgent, cwd, nativeSkillNames, signal) {
  const presets = hostCtx.get?.('agentPresets');
  const skillRegistry = presets?.serviceFor?.(parentAgent, 'skills') ?? hostCtx.get?.('skills');
  if (!skillRegistry || typeof skillRegistry.list !== 'function') return [];
  try {
    const skills = await skillRegistry.list({ scope: parentAgent, cwd, signal });
    if (!Array.isArray(skills)) return [];
    return skills
      .filter((item) => {
        if (!item || typeof item.name !== 'string' || item.invocation?.modelInvocable === false) {
          return false;
        }
        const normalized = item.name.trim().toLowerCase();
        return normalized.length > 0 && !nativeSkillNames.has(normalized);
      })
      .map((item) => ({
        name: item.name.trim(),
        description: typeof item.description === 'string' ? item.description.trim() : '',
      }));
  } catch {
    return [];
  }
}

/**
 * Build the `<dsh-host-environment>` block for the current turn.
 *
 * @param {{
 *   hostCtx: any;
 *   parentAgent: any;
 *   turnContext: any;
 *   toolSet: any;
 *   bridgedTools: Array<{ name: string; description: string }>;
 *   mcpToDsh: Map<string, string>;
 *   dshToMcp: Map<string, string>;
 *   mcpServerName: string;
 *   mcpBridged: boolean;
 *   nativeContext?: { mcpServers?: Iterable<string>; skillNames?: Iterable<string> } | null;
 * }} params
 * @returns {Promise<string>}
 */
export async function buildDshHostEnvironmentBlock(params) {
  const {
    hostCtx,
    parentAgent,
    turnContext,
    toolSet,
    bridgedTools,
    dshToMcp,
    mcpServerName,
    mcpBridged,
    nativeContext,
  } = params;

  const presetId = turnContext.agentPresetId || null;
  if (presetId === 'minimal') {
    return '';
  }

  const profileContext = hostCtx.get?.('profileContext');
  const dshHome = profileContext?.home || process.env.DSH_HOME || '';
  const profileName = profileContext?.name || '';
  let webUrl = '';
  try {
    const webApp = hostCtx.get?.('webApp');
    if (webApp && typeof webApp.getAdvertisedUrl === 'function') {
      webUrl = String(webApp.getAdvertisedUrl() || '');
    }
  } catch {}

  const bridgedDshNames = mcpBridged ? new Set(dshToMcp.keys()) : new Set();
  const nativeMcpServers = new Set();
  for (const name of nativeContext?.mcpServers || []) {
    const normalized = normalizeMcpServerName(name);
    if (normalized) nativeMcpServers.add(normalized);
  }
  const nativeSkillNames = new Set();
  for (const name of nativeContext?.skillNames || []) {
    const normalized = String(name || '').trim().toLowerCase();
    if (normalized) nativeSkillNames.add(normalized);
  }
  const [{ personaParts, extraSections }, skills] = await Promise.all([
    collectPresetAndPluginGuidance(
      hostCtx,
      parentAgent,
      toolSet,
      bridgedDshNames,
      nativeMcpServers,
      turnContext.signal,
    ),
    bridgedDshNames.has('skill') || (!mcpBridged && dshToMcp.has('skill'))
      ? collectVisibleSkills(hostCtx, parentAgent, turnContext.cwd, nativeSkillNames, turnContext.signal)
      : Promise.resolve([]),
  ]);

  const lines = [
    '<dsh-host-environment>',
    'You are running inside DeepSeek Harness (DSH) as an integrated coding agent.',
    'When the user refers to "this app", "this page", "this session", or "installing/managing plugins", they mean the DeepSeek Harness host running this session.',
    '',
    'Tool division of labor:',
    '- Use your own native tools for local file reading/editing, search, and shell commands.',
  ];

  if (mcpBridged && bridgedTools.length > 0) {
    if (turnContext.planMode) {
      lines.push(
        `- Plan mode is active: inspect and produce a concrete plan without mutating files or host state. Only read-only \`${mcpServerName}\` host tools are exposed during planning.`,
      );
    } else {
      lines.push(
        `- Use the \`${mcpServerName}\` MCP server for DSH host operations (plugins, skills, schedules, goals, subagents, user-installed DSH plugin tools, etc.) instead of manually editing \`~/.dsh\` configuration files.`,
      );
    }
  } else if (turnContext.planMode) {
    lines.push(
      '- Plan mode is active: inspect and produce a concrete plan without mutating files or host state. Wait for the user to disable plan mode before implementing.',
    );
  }

  const facts = [];
  if (profileName) facts.push(`profile=${profileName}`);
  if (dshHome) facts.push(`DSH_HOME=${dshHome}`);
  if (presetId) facts.push(`preset=${presetId}`);
  facts.push(`permission=${turnContext.permission}`);
  facts.push(`planMode=${turnContext.planMode ? 'on' : 'off'}`);
  if (webUrl) facts.push(`webUrl=${webUrl}`);
  lines.push('', `Host runtime: ${facts.join(' | ')}`);

  if (personaParts.length > 0) {
    lines.push('', 'Active DSH preset instructions:', ...personaParts);
  }

  if (extraSections.length > 0) {
    lines.push('', 'Active DSH plugin guidance:');
    for (const sec of extraSections) {
      lines.push(`[${sec.name}]`, sec.text);
    }
  }

  if (skills.length > 0) {
    const skillMcpName = dshToMcp.get('skill') || 'skill';
    lines.push(
      '',
      mcpBridged && bridgedDshNames.has('skill')
        ? `Available DSH skills (load via \`${mcpServerName}\` tool \`${skillMcpName}\`, e.g. \`dsh-doc\` for DSH documentation):`
        : 'Available DSH skills:',
    );
    for (const skill of skills) {
      const summary = skill.description ? truncateText(skill.description, 240) : '';
      lines.push(summary ? `- ${skill.name}: ${summary}` : `- ${skill.name}`);
    }
  }

  lines.push('</dsh-host-environment>');
  return lines.join('\n');
}
