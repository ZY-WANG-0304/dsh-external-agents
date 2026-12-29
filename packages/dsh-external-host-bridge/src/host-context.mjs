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
 *   and non-basic plugin prompt sections. Skills and MCP are delivered through the
 *   provider's native mechanisms and are not listed here.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION, renderPrompt } from '@deepseek-ai/dsh-system-prompt';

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

const MCP_RESOURCE_TOOL_NAMES = [
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
];

function normalizeMcpServerKey(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
}

function collectBridgedMcpServers(bridgedDshNames) {
  const servers = new Set();
  for (const name of bridgedDshNames) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) continue;
    const rest = name.slice('mcp__'.length);
    const sepIdx = rest.indexOf('__');
    if (sepIdx > 0) {
      const normalized = normalizeMcpServerKey(rest.slice(0, sepIdx));
      if (normalized) servers.add(normalized);
    }
  }
  return servers;
}

function shouldSkipSection(name, bridgedDshNames, bridgedMcpServers) {
  if (!name || SKIPPED_SECTION_NAMES.has(name)) return true;
  if (name === PERSONA_PREFIX_SECTION || name === PERSONA_SUFFIX_SECTION) return true;
  if (name === 'mcp-resource-servers') {
    return !MCP_RESOURCE_TOOL_NAMES.some((toolName) => bridgedDshNames.has(toolName));
  }
  if (name.startsWith('mcp:')) {
    const serverKey = normalizeMcpServerKey(name.slice('mcp:'.length));
    return !serverKey || !bridgedMcpServers.has(serverKey);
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

const MAX_GLOBAL_INSTRUCTIONS_READ_BYTES = 64 * 1024;
const MAX_GLOBAL_INSTRUCTIONS_CHARS = 4000;

function truncateText(text, maxChars) {
  const trimmed = String(text || '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, '')}\n...(truncated)`;
}

function readGlobalDshInstructions(dshHome) {
  if (!dshHome) return '';
  const filePath = join(dshHome, 'AGENTS.md');
  if (!existsSync(filePath)) return '';
  let fd;
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size <= 0) return '';
    const readBytes = Math.min(info.size, MAX_GLOBAL_INSTRUCTIONS_READ_BYTES);
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(readBytes);
    const actual = readSync(fd, buf, 0, readBytes, 0);
    const content = new StringDecoder('utf8').write(buf.subarray(0, actual)).trim();
    if (!content) return '';
    const truncated = truncateText(content, MAX_GLOBAL_INSTRUCTIONS_CHARS);
    return info.size > actual && !truncated.endsWith('...(truncated)')
      ? `${truncated}\n...(truncated)`
      : truncated;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Extract non-default preset persona and non-basic plugin prompt sections from
 * `ctx.systemPrompt.assemble(...)` without leaking excluded tool docs.
 *
 * @param {any} hostCtx
 * @param {any} parentAgent
 * @param {any} toolSet
 * @param {Set<string>} bridgedDshNames
 * @param {AbortSignal} signal
 */
async function collectPresetAndPluginGuidance(hostCtx, parentAgent, toolSet, bridgedDshNames, signal) {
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
      if (!shouldSkipSection(section.name, bridgedDshNames, bridgedMcpServers)) {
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
 * @param {AbortSignal} signal
 */
export async function collectVisibleSkills(hostCtx, parentAgent, cwd, signal) {
  const presets = hostCtx.get?.('agentPresets');
  const skillRegistry = presets?.serviceFor?.(parentAgent, 'skills') ?? hostCtx.get?.('skills');
  if (!skillRegistry || typeof skillRegistry.list !== 'function') return [];
  try {
    const skills = await skillRegistry.list({ scope: parentAgent, cwd, signal });
    if (!Array.isArray(skills)) return [];
    return skills
      .filter((item) => item && typeof item.name === 'string' && item.invocation?.modelInvocable !== false)
      .map((item) => ({
        name: item.name,
        description: typeof item.description === 'string' ? item.description.trim() : '',
        ...(typeof item.source === 'string' && item.source ? { source: item.source } : {}),
        ...(typeof item.provider === 'string' && item.provider ? { provider: item.provider } : {}),
      }));
  } catch {
    return [];
  }
}

/**
 * Load the full definitions of the DSH skills selected for one turn. Native
 * skill delivery needs the body and resource base, not just the catalog entry.
 * @param {any} hostCtx
 * @param {any} parentAgent
 * @param {string} cwd
 * @param {AbortSignal} signal
 * @param {{ disabledSkills?: readonly string[] }} [options]
 */
export async function collectVisibleSkillDefinitions(hostCtx, parentAgent, cwd, signal, options = {}) {
  const presets = hostCtx.get?.('agentPresets');
  const skillRegistry = presets?.serviceFor?.(parentAgent, 'skills') ?? hostCtx.get?.('skills');
  if (!skillRegistry || typeof skillRegistry.list !== 'function' || typeof skillRegistry.get !== 'function') {
    return [];
  }
  const disabled = new Set(Array.isArray(options.disabledSkills) ? options.disabledSkills : []);
  try {
    const summaries = await skillRegistry.list({ scope: parentAgent, cwd, signal });
    if (!Array.isArray(summaries)) return [];
    const visible = summaries.filter(
      (item) =>
        item &&
        typeof item.name === 'string' &&
        item.invocation?.modelInvocable !== false &&
        !disabled.has(item.name),
    );
    const definitions = [];
    for (const summary of visible) {
      try {
        const definition = await skillRegistry.get(summary.name, {
          scope: parentAgent,
          cwd,
          signal,
        });
        if (!definition || typeof definition.content !== 'string') continue;
        definitions.push({
          name: definition.name,
          description: typeof definition.description === 'string' ? definition.description : '',
          content: definition.content,
          ...(typeof definition.whenToUse === 'string' && definition.whenToUse
            ? { whenToUse: definition.whenToUse }
            : {}),
          ...(typeof definition.provider === 'string' && definition.provider
            ? { provider: definition.provider }
            : {}),
          ...(typeof definition.source === 'string' && definition.source
            ? { source: definition.source }
            : {}),
          ...(definition.resourceBase && typeof definition.resourceBase === 'object'
            ? { resourceBase: definition.resourceBase }
            : {}),
        });
      } catch {
        // A single unreadable skill must not stop the other selected skills.
      }
    }
    return definitions;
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
 *   globalInstructions?: boolean;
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
  const { personaParts, extraSections } = await collectPresetAndPluginGuidance(
    hostCtx,
    parentAgent,
    toolSet,
    bridgedDshNames,
    turnContext.signal,
  );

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
        `- Use the \`${mcpServerName}\` MCP server for DSH host operations (plugins, schedules, goals, subagents, user-installed DSH plugin tools, etc.) instead of manually editing \`~/.dsh\` configuration files.`,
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

  if (params.globalInstructions === true) {
    const globalInstructionsText = readGlobalDshInstructions(dshHome);
    if (globalInstructionsText) {
      lines.push('', `DSH global instructions (${join(dshHome, 'AGENTS.md')}):`, globalInstructionsText);
    }
  }

  if (extraSections.length > 0) {
    lines.push('', 'Active DSH plugin guidance:');
    for (const sec of extraSections) {
      lines.push(`[${sec.name}]`, sec.text);
    }
  }

  lines.push('</dsh-host-environment>');
  return lines.join('\n');
}
