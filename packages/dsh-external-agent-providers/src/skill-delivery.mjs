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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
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
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${safe}-${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function writeSkillDir(parentDir, skill, usedNames) {
  if (!skill || typeof skill.name !== 'string' || !skill.name) return;
  const safeDirName = sanitizeSkillDirName(skill.name, usedNames);
  const resolvedParent = resolve(parentDir);
  const dir = resolve(resolvedParent, safeDirName);
  if (!dir.startsWith(`${resolvedParent}${sep}`)) return;
  mkdirSync(dir);
  const base = skill.resourceBase;
  if (base && base.kind === 'directory' && typeof base.path === 'string' && existsSync(base.path)) {
    try {
      // Link the resource tree instead of copying every turn. The generated
      // SKILL.md is written below; the provider's loader follows the links.
      for (const entry of readdirSync(base.path, { withFileTypes: true })) {
        if (entry.name.toLowerCase() === 'skill.md') continue;
        const target = join(dir, entry.name);
        try {
          symlinkSync(join(base.path, entry.name), target);
        } catch {}
      }
    } catch {
      // A resource directory that cannot be linked must not prevent the
      // instructions from being available; the relative paths simply fail later.
    }
  }
  const body = typeof skill.content === 'string' ? skill.content : '';
  writeFileSync(join(dir, 'SKILL.md'), `${frontmatter(skill)}${body}${resourceNote(skill)}`, 'utf8');
}
function linkEntries(source, target, skip) {
  if (!existsSync(source)) return;
  for (const name of readdirSync(source)) {
    if (name.toLowerCase() === skip || existsSync(join(target, name))) continue;
    symlinkSync(resolve(source, name), join(target, name));
  }
}

function materialize(skills, prefix, home, segments = []) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    let target = root;
    let source = home;
    for (const segment of segments) {
      linkEntries(source, target, segment);
      source = join(source, segment);
      target = join(target, segment);
      mkdirSync(target);
    }
    const usedNames = new Set();
    for (const skill of skills) writeSkillDir(target, skill, usedNames);
    if (source) linkEntries(source, target);
    return root;
  } catch (error) {
    removeSkillRoot(root);
    throw error;
  }
}

export function createSkillRoot(skills) {
  return materialize(skills, 'dsh-external-agents-skills-');
}

export function createClaudeSkillHome(skills, env = process.env) {
  const home = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  mkdirSync(join(home, 'projects'), { recursive: true, mode: 0o700 });
  const root = materialize(skills, 'dsh-external-agents-claude-skills-', home, ['skills']);
  const config = join(homedir(), '.claude.json');
  if (!env.CLAUDE_CONFIG_DIR && existsSync(config) && !existsSync(join(root, '.claude.json'))) {
    try { symlinkSync(config, join(root, '.claude.json')); } catch (error) { removeSkillRoot(root); throw error; }
  }
  return root;
}

export function createAntigravitySkillHome(skills, env = process.env) {
  const home = env.GEMINI_HOME || join(homedir(), '.gemini');
  for (const name of ['antigravity-cli', 'antigravity']) mkdirSync(join(home, name), { recursive: true, mode: 0o700 });
  return materialize(skills, 'dsh-external-agents-agy-skills-', home, ['config', 'skills']);
}

export function removeSkillRoot(root) {
  if (!root) return;
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}

export function spawnWithSkillRoot(spawn, options, root) {
  try {
    return spawn(options);
  } catch (error) {
    removeSkillRoot(root);
    throw error;
  }
}
