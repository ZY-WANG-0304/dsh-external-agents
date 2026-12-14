/**
 * Lightweight, zero-@deepseek-ai/* inspection of native MCP servers and skills
 * already configured for local external CLI agents (`codex`, `claude`, `agy`).
 *
 * Used by `dsh-external-host-bridge` to deduplicate MCP servers and DSH skills
 * so external agents reuse their own native setup without duplicate tool schemas
 * or repeated skill listings.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const CODEX_PROBE_CACHE_TTL_MS = 30_000;
const CODEX_PROBE_TIMEOUT_MS = 2500;
const MAX_PROBE_CACHE_ENTRIES = 64;
const codexProbeCache = new Map();
const codexProbeInFlight = new Map();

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
  const raw = safeReadText(skillMdPath).replace(/^\uFEFF/, '');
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
 * @param {Set<string>} [visitedRealpaths]
 */
export function collectSkillNamesFromDirs(rootDirs, target, visitedRealpaths = new Set()) {
  for (const rootDir of rootDirs) {
    if (!rootDir || !existsSync(rootDir)) continue;
    let canonicalRoot = rootDir;
    try {
      canonicalRoot = realpathSync(rootDir);
    } catch {
      canonicalRoot = resolve(rootDir);
    }
    if (visitedRealpaths.has(canonicalRoot)) continue;
    visitedRealpaths.add(canonicalRoot);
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
        collectSkillNamesFromDirs([entryPath], target, visitedRealpaths);
      }
    }
  }
}

function stripTomlComment(rawLine) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let idx = 0; idx < rawLine.length; idx += 1) {
    const ch = rawLine[idx];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return rawLine.slice(0, idx);
    }
  }
  return rawLine;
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
    const line = stripTomlComment(rawLine).trim();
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
      if (enabledMatch) {
        servers.set(currentServer, enabledMatch[1].toLowerCase() !== 'false');
      }
    }
  }

  return [...servers.entries()].filter(([, enabled]) => enabled).map(([name]) => name);
}

function isPathInsideOrEqual(targetPath, basePath) {
  const rel = relative(basePath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function collectJsonMcpServerNames(filePath, target, cwd, disabledNames = new Set()) {
  const parsed = safeReadJson(filePath);
  if (!parsed) return;
  const addDisabledList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) {
        disabledNames.add(item.trim());
      }
    }
  };
  const addMap = (mapObj) => {
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return;
    for (const [name, cfg] of Object.entries(mapObj)) {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) continue;
      if (cfg && typeof cfg === 'object' && (cfg.disabled === true || cfg.enabled === false)) {
        disabledNames.add(trimmed);
        target.delete(trimmed);
        continue;
      }
      if (!disabledNames.has(trimmed)) {
        target.add(trimmed);
      }
    }
  };
  addDisabledList(parsed.disabledMcpjsonServers);
  addMap(parsed.mcpServers);
  if (cwd && parsed.projects && typeof parsed.projects === 'object') {
    const normalizedCwd = resolve(cwd);
    const matchedProjects = [];
    for (const [projectPath, projectCfg] of Object.entries(parsed.projects)) {
      if (!projectCfg || typeof projectCfg !== 'object') continue;
      try {
        const resolvedProject = resolve(projectPath);
        if (isPathInsideOrEqual(normalizedCwd, resolvedProject)) {
          matchedProjects.push([resolvedProject.length, projectCfg]);
        }
      } catch {}
    }
    matchedProjects.sort((a, b) => a[0] - b[0]);
    for (const [, projectCfg] of matchedProjects) {
      addDisabledList(projectCfg.disabledMcpjsonServers);
      addMap(projectCfg.mcpServers);
    }
  }
  for (const disabled of disabledNames) {
    target.delete(disabled);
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

function probeCodexMcpListViaCli(binary, cwd, signal, timeoutMs) {
  return new Promise((resolvePromise) => {
    if (!binary || signal?.aborted) {
      resolvePromise(null);
      return;
    }
    let settled = false;
    let child = null;
    const onAbort = () => {
      if (child) {
        try { child.kill('SIGKILL'); } catch {}
      }
      finish(null);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolvePromise(value);
    };
    try {
      child = execFile(
        binary,
        ['mcp', 'list', '--json'],
        {
          cwd: cwd && existsSync(cwd) ? cwd : undefined,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
        },
        (error, stdout) => {
          if (error || !stdout) {
            finish(null);
            return;
          }
          try {
            const parsed = JSON.parse(stdout);
            if (!Array.isArray(parsed)) {
              finish(null);
              return;
            }
            const names = [];
            for (const item of parsed) {
              if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
              if (item.enabled === false) continue;
              names.push(item.name.trim());
            }
            finish(names);
          } catch {
            finish(null);
          }
        },
      );
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    } catch {
      finish(null);
    }
  });
}

function probeCodexSkillsViaAppServer(binary, cwd, signal, timeoutMs) {
  return new Promise((resolvePromise) => {
    if (!binary || signal?.aborted) {
      resolvePromise(null);
      return;
    }
    let settled = false;
    let child = null;
    let timer = null;
    let rl = null;
    const onAbort = () => finish(null);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (timer) clearTimeout(timer);
      if (rl) {
        try { rl.close(); } catch {}
      }
      if (child) {
        try { child.kill('SIGKILL'); } catch {}
      }
      resolvePromise(value);
    };

    try {
      child = spawn(binary, ['app-server'], {
        cwd: cwd && existsSync(cwd) ? cwd : undefined,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      finish(null);
      return;
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => finish(null), timeoutMs);
    child.once('error', () => finish(null));
    child.once('exit', () => finish(null));
    child.stdin?.on('error', () => {});

    rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line || !line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error) {
          finish(null);
          return;
        }
        const targetCwd = cwd || process.cwd();
        try {
          child.stdin.write(
            JSON.stringify({
              id: 2,
              method: 'skills/list',
              params: { cwds: [targetCwd] },
            }) + '\n',
          );
        } catch {
          finish(null);
        }
        return;
      }
      if (msg.id === 2) {
        if (msg.error || !Array.isArray(msg.result?.data)) {
          finish(null);
          return;
        }
        const names = new Set();
        for (const group of msg.result.data) {
          if (!Array.isArray(group?.skills)) continue;
          for (const skill of group.skills) {
            if (!skill || typeof skill.name !== 'string' || !skill.name.trim()) continue;
            if (skill.enabled === false) continue;
            names.add(skill.name.trim());
          }
        }
        finish([...names]);
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'dsh-external-agents', version: '0.2.0' },
            capabilities: { experimentalApi: true },
          },
        }) + '\n',
      );
    } catch {
      finish(null);
    }
  });
}

/**
 * Query Codex CLI directly for active MCP servers (`codex mcp list --json`) and
 * enabled skills (`codex app-server` `skills/list`), with short TTL caching and
 * automatic fallback to local file inspection when the CLI probe fails.
 *
 * @param {{ binary?: string | null; cwd?: string; signal?: AbortSignal; homeDir?: string; codexHome?: string; timeoutMs?: number; cacheTtlMs?: number }} [options]
 */
export async function probeCodexNativeContext(options = {}) {
  const binary = typeof options.binary === 'string' && options.binary.trim() ? options.binary.trim() : '';
  const cwd = typeof options.cwd === 'string' ? options.cwd : '';
  const codexHome = options.codexHome || process.env.CODEX_HOME || '';
  const ttlMs = typeof options.cacheTtlMs === 'number' ? options.cacheTtlMs : CODEX_PROBE_CACHE_TTL_MS;
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : CODEX_PROBE_TIMEOUT_MS;
  const cacheKey = `${binary}\0${cwd}\0${codexHome}`;

  if (ttlMs > 0) {
    const cached = codexProbeCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < ttlMs) {
      return cached.value;
    }
    const existing = codexProbeInFlight.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const runProbe = async () => {
    let cliMcpServers = null;
    let cliSkillNames = null;
    if (binary) {
      [cliMcpServers, cliSkillNames] = await Promise.all([
        probeCodexMcpListViaCli(binary, cwd, options.signal, timeoutMs),
        probeCodexSkillsViaAppServer(binary, cwd, options.signal, timeoutMs),
      ]);
    }

    const fallback =
      cliMcpServers === null || cliSkillNames === null
        ? inspectCodexNativeContext({
            cwd,
            homeDir: options.homeDir,
            codexHome: options.codexHome,
          })
        : null;

    const result = {
      mcpServers: cliMcpServers ?? fallback?.mcpServers ?? [],
      skillNames: cliSkillNames ?? fallback?.skillNames ?? [],
    };

    if (
      ttlMs > 0 &&
      binary &&
      !options.signal?.aborted &&
      cliMcpServers !== null &&
      cliSkillNames !== null
    ) {
      if (codexProbeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
        const oldestKey = codexProbeCache.keys().next().value;
        if (oldestKey !== undefined) codexProbeCache.delete(oldestKey);
      }
      codexProbeCache.set(cacheKey, { ts: Date.now(), value: result });
    }

    return result;
  };

  const promise = runProbe();
  if (ttlMs > 0 && binary) {
    codexProbeInFlight.set(cacheKey, promise);
    promise.finally(() => {
      if (codexProbeInFlight.get(cacheKey) === promise) {
        codexProbeInFlight.delete(cacheKey);
      }
    });
  }
  return promise;
}

/**
 * Inspect Claude Code CLI native MCP servers and skills.
 * @param {{ cwd?: string; homeDir?: string; claudeHome?: string }} [options]
 */
export function inspectClaudeNativeContext(options = {}) {
  const home = options.homeDir || homedir();
  const claudeHome = options.claudeHome || process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const mcpServers = new Set();
  const disabledServers = new Set();
  const skillNames = new Set();

  collectJsonMcpServerNames(join(home, '.claude.json'), mcpServers, options.cwd, disabledServers);
  collectJsonMcpServerNames(join(claudeHome, 'settings.json'), mcpServers, options.cwd, disabledServers);
  for (const dir of walkAncestors(options.cwd)) {
    collectJsonMcpServerNames(join(dir, '.mcp.json'), mcpServers, options.cwd, disabledServers);
    collectJsonMcpServerNames(join(dir, '.claude', 'settings.json'), mcpServers, options.cwd, disabledServers);
    collectJsonMcpServerNames(join(dir, '.claude', 'settings.local.json'), mcpServers, options.cwd, disabledServers);
  }
  for (const disabled of disabledServers) {
    mcpServers.delete(disabled);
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
