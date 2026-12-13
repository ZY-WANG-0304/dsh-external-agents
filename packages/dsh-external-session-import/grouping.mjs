import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

function contains(parent, child) {
  return parent === child || child.startsWith(parent + sep);
}

// Avoid launching Git for ordinary projects. Stop at the nearest repository,
// including submodules, even when an ancestor is itself a linked worktree.
async function linkedRoot(cwd, signal) {
  let root = cwd;
  for (;;) {
    const marker = await lstat(join(root, '.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (marker) return marker.isFile() ? root : null;
    signal?.throwIfAborted();
    if (dirname(root) === root) return null;
    root = dirname(root);
  }
}

async function git(cwd, signal, ...args) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE']) delete env[key];
  const { stdout } = await run('git', ['-C', cwd, ...args], { env, signal, timeout: 3000 });
  return stdout.replace(/\n$/, '');
}

async function mainCheckout(root, signal) {
  const listing = await git(root, signal, 'worktree', 'list', '--porcelain', '-z');
  const records = listing.split('\0\0').map(record => record.split('\0'));
  const first = records[0];
  if (first.includes('bare') || !first[0].startsWith('worktree ')) return null;
  if (!records.slice(1).some(fields => fields[0] === 'worktree ' + root)) return null;
  const main = await realpath(first[0].slice(9));
  const common = async path => realpath(await git(path, signal, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  return await common(root) === await common(main) ? main : null;
}

export async function groupingFor(path, registered, signal) {
  const keep = { target: path, candidates: [] };
  try {
    const root = await linkedRoot(path, signal);
    if (!root) return keep;
    const main = await mainCheckout(root, signal);
    if (!main) return keep;
    const mapped = resolve(main, relative(root, path));
    const local = registered.filter(p => contains(root, p) && contains(p, path));
    const remote = registered.filter(p => contains(main, p) && contains(p, mapped));
    const candidates = [...new Set([...local, ...remote, main])].filter(p => p !== path);
    const boundaries = local.length ? local : remote;
    const target = local.includes(path) || boundaries.length > 1 ? path : boundaries[0] ?? main;
    return { target, candidates, main, root };
  } catch {
    signal?.throwIfAborted();
    return keep;
  }
}
