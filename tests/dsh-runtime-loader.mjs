/**
 * Node ESM loader hook that resolves `@deepseek-ai/*` and `zod` imports from
 * a mounted DSH runtime's `node_modules` (e.g. inside DeepSeek Harness.app's
 * `app.asar` when run under Electron `ELECTRON_RUN_AS_NODE=1`, or a local
 * `DSH_MODULES_DIR`).
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

const dshModulesDir =
  process.env.DSH_MODULES_DIR ||
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules';

function resolvePackageEntry(pkgDir, subpath = '.') {
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return null;
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const exportsField = pkg.exports;
  let target = null;
  if (exportsField && typeof exportsField === 'object') {
    const entry = exportsField[subpath];
    if (typeof entry === 'string') target = entry;
    else if (entry && typeof entry === 'object') {
      target = entry.import || entry.default || entry.node;
    }
  }
  if (!target && subpath === '.') {
    target = pkg.module || pkg.main || 'index.js';
  }
  if (!target) return null;
  return resolvePath(pkgDir, target);
}

export function resolve(specifier, context, nextResolve) {
  if (specifier === 'dsh-hybrid-agent-loop/history' || specifier === 'dsh-hybrid-agent-loop/binding-store') {
    const pkg = new URL('../packages/dsh-hybrid-agent-loop/', import.meta.url);
    const { exports } = JSON.parse(readFileSync(new URL('package.json', pkg), 'utf8'));
    return { url: new URL(exports[`./${specifier.split('/')[1]}`], pkg).href, shortCircuit: true };
  }
  if (
    specifier.startsWith('@deepseek-ai/') ||
    specifier === 'zod' ||
    specifier.startsWith('zod/')
  ) {
    try {
      return nextResolve(specifier, context);
    } catch {
      const parts = specifier.split('/');
      const isScoped = specifier.startsWith('@');
      const pkgName = isScoped ? `${parts[0]}/${parts[1]}` : parts[0];
      const rest = parts.slice(isScoped ? 2 : 1).join('/');
      const subpath = rest ? `./${rest}` : '.';
      const pkgDir = join(dshModulesDir, pkgName);
      const entry = resolvePackageEntry(pkgDir, subpath);
      if (entry && existsSync(entry)) {
        return { url: pathToFileURL(realpathSync(entry)).href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}
