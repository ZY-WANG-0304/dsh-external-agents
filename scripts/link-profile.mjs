#!/usr/bin/env node
/**
 * Link the `dsh-external-agents` workspace packages (and optionally a standalone
 * `dsh-turn-rollback` package when `--rollback-dir` is given) into a target DSH profile directory
 * (e.g. `~/.dsh/profiles/test-external-agents`) without touching any other profile.
 *
 * Usage:
 *   node scripts/link-profile.mjs <profileDir> [--enable] [--rollback-dir <path>]
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function resolvePackages(rollbackDir = '') {
  const packages = [
    ['dsh-external-agent-providers', join(repoRoot, 'packages', 'dsh-external-agent-providers')],
    ['dsh-hybrid-agent-loop', join(repoRoot, 'packages', 'dsh-hybrid-agent-loop')],
    ['dsh-external-host-bridge', join(repoRoot, 'packages', 'dsh-external-host-bridge')],
    ['dsh-external-session-import', join(repoRoot, 'packages', 'dsh-external-session-import')],
    ['dsh-external-agents', join(repoRoot, 'packages', 'dsh-external-agents')],
  ];
  if (rollbackDir && existsSync(join(rollbackDir, 'package.json'))) {
    packages.push(['dsh-turn-rollback', resolve(rollbackDir)]);
  }
  return packages;
}

function linkDir(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    const stat = lstatSync(linkPath);
    if (stat.isSymbolicLink()) unlinkSync(linkPath);
    else throw new Error(`Refusing to overwrite non-symlink at ${linkPath}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  symlinkSync(target, linkPath, 'dir');
}

export function linkSuiteIntoProfile(
  profileDir,
  { enableBundle = false, rollbackDir = '' } = {},
) {
  const absProfile = resolve(profileDir);
  const packages = resolvePackages(rollbackDir);
  mkdirSync(absProfile, { recursive: true });
  const nodeModules = join(absProfile, 'node_modules');
  // Clean up legacy `dsh-external-subagent-bridge` symlink if migrating from an older profile.
  const legacyLink = join(nodeModules, 'dsh-external-subagent-bridge');
  try {
    if (lstatSync(legacyLink).isSymbolicLink()) unlinkSync(legacyLink);
  } catch {}
  for (const [pkgName, pkgPath] of packages) {
    linkDir(pkgPath, join(nodeModules, pkgName));
  }
  const pkgJsonPath = join(absProfile, 'package.json');
  const manifest = existsSync(pkgJsonPath)
    ? JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    : { name: 'dsh-profile-custom', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  manifest.dependencies ||= {};
  delete manifest.dependencies['dsh-external-subagent-bridge'];
  for (const [pkgName, pkgPath] of packages) {
    manifest.dependencies[pkgName] = `link:${pkgPath}`;
  }
  if (enableBundle) {
    manifest.dsh ||= {};
    manifest.dsh.profile ||= {};
    const bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : [];
    if (!bundles.includes('dsh-external-agents')) {
      bundles.push('dsh-external-agents');
    }
    if (rollbackDir && packages.some(([name]) => name === 'dsh-turn-rollback') && !bundles.includes('dsh-turn-rollback')) {
      bundles.push('dsh-turn-rollback');
    }
    manifest.dsh.profile.bundles = bundles;
  }
  writeFileSync(pkgJsonPath, JSON.stringify(manifest, null, 2) + '\n');
  return { profileDir: absProfile, linked: packages.map(([name]) => name) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let target = '';
  let enableBundle = false;
  let rollbackDir = '';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--enable') {
      enableBundle = true;
    } else if (arg === '--rollback-dir' && args[i + 1]) {
      rollbackDir = args[++i];
    } else if (!target && !arg.startsWith('-')) {
      target = arg;
    }
  }
  if (!target) {
    console.error('Usage: node scripts/link-profile.mjs <profileDir> [--enable] [--rollback-dir <path>]');
    process.exit(1);
  }
  const result = linkSuiteIntoProfile(target, { enableBundle, rollbackDir });
  console.log(`Linked ${result.linked.length} packages (${result.linked.join(', ')}) into ${result.profileDir}`);
}
