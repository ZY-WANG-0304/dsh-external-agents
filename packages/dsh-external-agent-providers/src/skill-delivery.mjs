/**
 * Provider-native delivery of DSH skills.
 *
 * The host bridge hands drivers the full skill definitions selected for the turn.
 * Drivers materialize those definitions in the shape each provider understands:
 *   - Claude Code: a temporary config home passed with `CLAUDE_CONFIG_DIR`
 *   - Codex: a temporary skill root registered through `skills/extraRoots/set`
 *   - Antigravity: a temporary `.gemini` home passed with `--gemini-dir`
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  lstatSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

function yamlValue(value) {
  return JSON.stringify(String(value ?? ''));
}

function frontmatter(skill) {
  const lines = ['---', `name: ${yamlValue(skill.name)}`, `description: ${yamlValue(skill.description || skill.name)}`];
  if (typeof skill.whenToUse === 'string' && skill.whenToUse.trim()) {
    lines.push(`whenToUse: ${yamlValue(skill.whenToUse.trim())}`);
  }
  lines.push('---', '');
  return lines.join('\n');
}

function resourceNote(skill) {
  const base = skill.resourceBase;
  if (!base || typeof base !== 'object') return '';
  if (base.kind === 'directory') {
    return '\n\n## Skill resources\n\nRelative paths in these instructions resolve against this skill directory.\n';
  }
  if (base.kind === 'url' && typeof base.url === 'string') {
    return `\n\n## Skill resources\n\nBase URL for this skill: ${base.url}\nResolve relative URLs mentioned by this skill against this base URL.\n`;
  }
  if (base.kind === 'opaque' && typeof base.description === 'string') {
    return `\n\n## Skill resources\n\n${base.description}\n`;
  }
  return '';
}

function sanitizeSkillDirName(rawName, usedNames) {
  const base = String(rawName || '')
    .replaceAll('\0', '')
    .replace(/[\\/]+/g, '__')
    .replace(/\.\.+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const safe = base && base !== '.' && base !== '..' ? base : 'skill';
  if (!usedNames) return safe;
  let candidate = safe;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    candidate = `${safe}-${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function writeSkillDir(parentDir, skill, usedNames) {
  if (!skill || typeof skill.name !== 'string' || !skill.name) return;
  const safeDirName = sanitizeSkillDirName(skill.name, usedNames);
  const resolvedParent = resolve(parentDir);
  const dir = resolve(resolvedParent, safeDirName);
  if (dir !== resolvedParent && !dir.startsWith(`${resolvedParent}${sep}`)) return;
  try {
    if (lstatSync(dir).isSymbolicLink()) unlinkSync(dir);
  } catch {}
  mkdirSync(dir, { recursive: true });
  const base = skill.resourceBase;
  if (base && base.kind === 'directory' && typeof base.path === 'string' && existsSync(base.path)) {
    try {
      // Link the resource tree instead of copying every turn. The generated
      // SKILL.md is written below; the provider's loader follows the links.
      for (const entry of readdirSync(base.path, { withFileTypes: true })) {
        if (entry.name === 'SKILL.md') continue;
        const target = join(dir, entry.name);
        try {
          symlinkSync(join(base.path, entry.name), target);
        } catch {
          try {
            cpSync(join(base.path, entry.name), target, { recursive: true, force: true });
          } catch {}
        }
      }
    } catch {
      // A resource directory that cannot be linked must not prevent the
      // instructions from being available; the relative paths simply fail later.
    }
  }
  const body = typeof skill.content === 'string' ? skill.content : '';
  writeFileSync(join(dir, 'SKILL.md'), `${frontmatter(skill)}${body}${resourceNote(skill)}`, 'utf8');
}

/** Build a temporary root containing `<skill>/SKILL.md` trees. */
export function createSkillRoot(skills) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-skills-'));
  const usedNames = new Set();
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (skill && typeof skill.name === 'string' && skill.name) writeSkillDir(root, skill, usedNames);
  }
  return root;
}

/**
 * Build a temporary Claude Code config home. Existing settings, credentials and
 * plugins are symlinked; only the user skills root is overlaid with the selected
 * DSH skills, so Claude's native skill loader sees them as ordinary user skills.
 */
export function createClaudeSkillHome(skills) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-claude-skills-'));
  const configuredRoot = process.env.CLAUDE_CONFIG_DIR;
  const realRoot = configuredRoot || join(homedir(), '.claude');
  const realConfigFile = configuredRoot
    ? join(configuredRoot, '.claude.json')
    : join(homedir(), '.claude.json');
  if (existsSync(realConfigFile)) {
    try {
      symlinkSync(realConfigFile, join(root, '.claude.json'));
    } catch {}
  }
  const entries = existsSync(realRoot) ? readdirSync(realRoot) : [];
  for (const entry of entries) {
    if (entry === 'skills') continue;
    try {
      symlinkSync(join(realRoot, entry), join(root, entry));
    } catch {}
  }
  // Keep provider state (threads, todos, plugins, backups) in the real home
  // even on a fresh install. These directories are created by Claude itself on
  // first use; linking them here prevents new state from living only in temp.
  for (const name of [
    'projects',
    'todos',
    'statsig',
    'session-env',
    'shell-snapshots',
    'file-history',
    'plans',
    'plugins',
    'backups',
  ]) {
    if (entries.includes(name)) continue;
    try {
      const target = join(realRoot, name);
      mkdirSync(target, { recursive: true });
      symlinkSync(target, join(root, name));
    } catch {}
  }
  const skillsDir = join(root, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const realSkills = join(realRoot, 'skills');
  for (const name of existsSync(realSkills) ? readdirSync(realSkills) : []) {
    try {
      symlinkSync(join(realSkills, name), join(skillsDir, name));
    } catch {}
  }
  const usedNames = new Set();
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (skill && typeof skill.name === 'string' && skill.name) writeSkillDir(skillsDir, skill, usedNames);
  }
  return root;
}

/**
 * Build a temporary Antigravity `.gemini` home. Existing Gemini configuration,
 * credentials and plugins are exposed through symlinks; only the skills root is
 * overlaid with the selected DSH skills, so the provider retains its normal
 * authentication and settings.
 */
export function createAntigravitySkillHome(skills) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-external-agents-agy-skills-'));
  const realRoot = process.env.GEMINI_HOME || join(homedir(), '.gemini');
  const rootEntries = existsSync(realRoot) ? readdirSync(realRoot) : [];
  for (const name of ['antigravity-cli', 'antigravity']) {
    if (rootEntries.includes(name)) continue;
    try {
      const target = join(realRoot, name);
      mkdirSync(target, { recursive: true });
      symlinkSync(target, join(root, name));
    } catch {}
  }
  for (const entry of rootEntries) {
    const src = join(realRoot, entry);
    if (entry === 'config') {
      const configDir = join(root, 'config');
      mkdirSync(configDir, { recursive: true });
      const configEntries = existsSync(src) ? readdirSync(src) : [];
      for (const child of configEntries) {
        const childSrc = join(src, child);
        if (child === 'skills') {
          const skillsDir = join(configDir, 'skills');
          mkdirSync(skillsDir, { recursive: true });
          for (const skillName of existsSync(childSrc) ? readdirSync(childSrc) : []) {
            try {
              symlinkSync(join(childSrc, skillName), join(skillsDir, skillName));
            } catch {}
          }
        } else {
          try {
            symlinkSync(childSrc, join(configDir, child));
          } catch {}
        }
      }
    } else {
      try {
        symlinkSync(src, join(root, entry));
      } catch {}
    }
  }
  const configDir = join(root, 'config');
  const skillsDir = join(configDir, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const usedNames = new Set();
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (skill && typeof skill.name === 'string' && skill.name) writeSkillDir(skillsDir, skill, usedNames);
  }
  return root;
}

export function removeSkillRoot(root) {
  if (!root) return;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
}
