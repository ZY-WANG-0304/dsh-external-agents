/**
 * Lightweight, zero-@deepseek-ai/* inspection of native MCP servers and skills
 * already configured for local external CLI agents (`codex`, `claude`, `agy`).
 *
 * Used by `dsh-external-host-bridge` to deduplicate MCP servers and DSH skills
 * so external agents reuse their own native setup without duplicate tool schemas
 * or repeated skill listings.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function safeReadText(filePath) {
  if (!filePath || !existsSync(filePath)) return '';
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function safeReadJson(filePath) {
  const raw = safeReadText(filePath);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractSkillNameFromFrontmatter(skillMdPath, fallbackName) {
  const raw = safeReadText(skillMdPath);
  if (!raw) return fallbackName;
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (match) {
    const nameLine = match[1].match(/^\s*name\s*:\s*(.+?)\s*$/m);
    if (nameLine) {
      const cleaned = nameLine[1].replace(/^['"]|['"]$/g, '').trim();
      if (cleaned) return cleaned;
    }
  }
  return fallbackName;
}

/**
 * Scan skill root directories for `SKILL.md` entries (including `.system/` subdirectories).
 * @param {string[]} rootDirs
 * @param {Set<string>} target
 */
export function collectSkillNamesFromDirs(rootDirs, target) {
  for (const rootDir of rootDirs) {
    if (!rootDir || !existsSync(rootDir)) continue;
    let entries;
    try {
      entries = readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry?.name || entry.name === '.DS_Store') continue;
      const entryPath = join(rootDir, entry.name);
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = statSync(entryPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      const skillMd = join(entryPath, 'SKILL.md');
      if (existsSync(skillMd)) {
        target.add(extractSkillNameFromFrontmatter(skillMd, entry.name));
        continue;
      }
      if (entry.name.startsWith('.')) {
        collectSkillNamesFromDirs([entryPath], target);
      }
    }
  }
}

/**
 * Parse `[mcp_servers.<name>]` / `[mcp_servers."<name>"]` table headers from Codex TOML.
 * Skips disabled servers (`enabled = false`).
 * @param {string} tomlText
 * @returns {string[]}
 */
export function parseCodexMcpServerNames(tomlText) {
  if (typeof tomlText !== 'string' || !tomlText) return [];
  const servers = new Map();
  let currentServer = null;
  let inDirectServerTable = false;

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const header = line.slice(1, -1).trim();
      const match = header.match(
        /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.(.+))?$/,
      );
      if (match) {
        const serverName = (match[1] || match[2] || match[3] || '').trim();
        const subTable = match[4];
        if (serverName) {
          if (!servers.has(serverName)) servers.set(serverName, true);
          currentServer = serverName;
          inDirectServerTable = !subTable;
        } else {
          currentServer = null;
          inDirectServerTable = false;
        }
      } else {
        currentServer = null;
        inDirectServerTable = false;
      }
      continue;
    }
    if (inDirectServerTable && currentServer) {
      const enabledMatch = line.match(/^enabled\s*=\s*(true|false)\b/i);
      if (enabledMatch && enabledMatch[1].toLowerCase() === 'false') {
        servers.set(currentServer, false);
      }
    }
  }

  return [...servers.entries()].filter(([, enabled]) => enabled).map(([name]) => name);
}

function collectJsonMcpServerNames(filePath, target, cwd) {
  const parsed = safeReadJson(filePath);
  if (!parsed) return;
  const addMap = (mapObj) => {
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return;
    for (const [name, cfg] of Object.entries(mapObj)) {
      if (!name || !name.trim()) continue;
      if (cfg && typeof cfg === 'object' && cfg.disabled === true) continue;
      target.add(name.trim());
    }
  };
  addMap(parsed.mcpServers);
  if (cwd && parsed.projects && typeof parsed.projects === 'object') {
    const normalizedCwd = resolve(cwd);
    for (const [projectPath, projectCfg] of Object.entries(parsed.projects)) {
      if (!projectCfg || typeof projectCfg !== 'object') continue;
      try {
        const resolvedProject = resolve(projectPath);
        if (
          normalizedCwd === resolvedProject ||
          normalizedCwd.startsWith(`${resolvedProject}/`) ||
          normalizedCwd.startsWith(`${resolvedProject}\\`)
        ) {
          addMap(projectCfg.mcpServers);
        }
      } catch {}
    }
  }
}

function walkAncestors(cwd, maxLevels = 6) {
  if (!cwd || typeof cwd !== 'string') return [];
  const dirs = [];
  let current;
  try {
    current = resolve(cwd);
  } catch {
    return [];
  }
  for (let depth = 0; depth < maxLevels; depth += 1) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

/**
 * Inspect Codex CLI native MCP servers and skills.
 * @param {{ cwd?: string; homeDir?: string; codexHome?: string }} [options]
 */
export function inspectCodexNativeContext(options = {}) {
  const home = options.homeDir || homedir();
  const codexHome = options.codexHome || process.env.CODEX_HOME || join(home, '.codex');
  const mcpServers = new Set();
  const skillNames = new Set();

  const globalToml = safeReadText(join(codexHome, 'config.toml'));
  for (const name of parseCodexMcpServerNames(globalToml)) {
    mcpServers.add(name);
  }
  for (const dir of walkAncestors(options.cwd)) {
    const projectToml = safeReadText(join(dir, '.codex', 'config.toml'));
    for (const name of parseCodexMcpServerNames(projectToml)) {
      mcpServers.add(name);
    }
  }

  const skillDirs = [
    join(codexHome, 'skills'),
    join(home, '.agents', 'skills'),
  ];
  for (const dir of walkAncestors(options.cwd)) {
    skillDirs.push(join(dir, '.codex', 'skills'), join(dir, '.agents', 'skills'));
  }
  collectSkillNamesFromDirs(skillDirs, skillNames);

  return {
    mcpServers: [...mcpServers],
    skillNames: [...skillNames],
  };
}

/**
 * Inspect Claude Code CLI native MCP servers and skills.
 * @param {{ cwd?: string; homeDir?: string; claudeHome?: string }} [options]
 */
export function inspectClaudeNativeContext(options = {}) {
  const home = options.homeDir || homedir();
  const claudeHome = options.claudeHome || process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const mcpServers = new Set();
  const skillNames = new Set();

  collectJsonMcpServerNames(join(home, '.claude.json'), mcpServers, options.cwd);
  collectJsonMcpServerNames(join(claudeHome, 'settings.json'), mcpServers, options.cwd);
  for (const dir of walkAncestors(options.cwd)) {
    collectJsonMcpServerNames(join(dir, '.mcp.json'), mcpServers, options.cwd);
    collectJsonMcpServerNames(join(dir, '.claude', 'settings.json'), mcpServers, options.cwd);
    collectJsonMcpServerNames(join(dir, '.claude', 'settings.local.json'), mcpServers, options.cwd);
  }

  const skillDirs = [
    join(claudeHome, 'skills'),
    join(home, '.agents', 'skills'),
  ];
  for (const dir of walkAncestors(options.cwd)) {
    skillDirs.push(join(dir, '.claude', 'skills'), join(dir, '.agents', 'skills'));
  }
  collectSkillNamesFromDirs(skillDirs, skillNames);

  return {
    mcpServers: [...mcpServers],
    skillNames: [...skillNames],
  };
}

/**
 * Inspect Antigravity CLI native MCP servers and skills.
 * @param {{ cwd?: string; homeDir?: string; geminiHome?: string }} [options]
 */
export function inspectAntigravityNativeContext(options = {}) {
  const home = options.homeDir || homedir();
  const geminiHome = options.geminiHome || join(home, '.gemini');
  const mcpServers = new Set();
  const skillNames = new Set();

  collectJsonMcpServerNames(join(geminiHome, 'config', 'mcp_config.json'), mcpServers, options.cwd);
  collectJsonMcpServerNames(join(geminiHome, 'antigravity-cli', 'mcp_config.json'), mcpServers, options.cwd);
  collectJsonMcpServerNames(join(geminiHome, 'antigravity', 'mcp_config.json'), mcpServers, options.cwd);

  const skillDirs = [
    join(geminiHome, 'config', 'skills'),
    join(geminiHome, 'antigravity-cli', 'builtin', 'skills'),
    join(geminiHome, 'antigravity', 'builtin', 'skills'),
    join(home, '.agents', 'skills'),
  ];
  for (const dir of walkAncestors(options.cwd)) {
    skillDirs.push(join(dir, '.agents', 'skills'));
  }
  collectSkillNamesFromDirs(skillDirs, skillNames);

  return {
    mcpServers: [...mcpServers],
    skillNames: [...skillNames],
  };
}
