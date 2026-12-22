import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { DSH_MODULES_DIR, YI_DRIVER_DIR } = process.env;
assert.ok(DSH_MODULES_DIR, 'Set DSH_MODULES_DIR to the target node_modules');
const modules = realpathSync(DSH_MODULES_DIR);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const official = join(modules, '@deepseek-ai/dsh-agent-loop');
const runtime = read(join(modules, '@deepseek-ai/dsh/package.json'));
const loop = read(join(official, 'package.json'));
assert.equal(runtime.name, '@deepseek-ai/dsh');
assert.equal(loop.name, '@deepseek-ai/dsh-agent-loop');
console.log(`DSH ${runtime.version}, Agent Loop ${loop.version}, Node ${process.version}`);
const peers = read('packages/dsh-hybrid-agent-loop/package.json').peerDependencies;
for (const name of [...Object.keys(peers), loop.name]) {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)));
  assert.ok(entry.startsWith(realpathSync(join(modules, name)) + '/'), `Unexpected runtime: ${entry}`);
}
for (const [file, baseline] of [['lib/index.js', 'upstream/dsh-agent-loop/index.js'],
  ['LICENSE', 'packages/dsh-hybrid-agent-loop/LICENSE.deepseek']]) {
  assert.ok(readFileSync(join(official, file)).equals(readFileSync(baseline)),
    `Review ${file} before accepting this baseline: npm run review:loop -- ${official}`);
}

const root = mkdtempSync(join(tmpdir(), 'verify-upgrade-'));
function suite(name, extra = {}) {
  console.log(`\n--- ${name} ---`);
  const result = spawnSync('npm', ['run', name], {
    env: { ...process.env, DSH_MODULES_DIR: modules, DSH_HOME: join(root, name),
      DSH_TEST_SQLITE: '0', YI_DRIVER_DIR: '', NO_COLOR: '1', ...extra },
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stdout + result.stderr);
    throw new Error(`${name} failed`);
  }
  const summary = result.stdout.split('\n').filter(line => /^(?:ℹ|#) (tests|pass|fail|skipped|todo|cancelled) /.test(line));
  console.log(summary.join('\n'));
  assert.match(result.stdout, /^(?:ℹ|#) pass [1-9]\d*$/m);
  assert.doesNotMatch(result.stdout, /^(?:ℹ|#) (?:skipped|todo|cancelled) [1-9]/m);
  if (name === 'test:native-diff') {
    const count = readFileSync('tests/native-baseline.txt', 'utf8').trim().split(/\r?\n/).length;
    assert.equal(Number(result.stdout.match(/^(?:ℹ|#) pass (\d+)/m)[1]), count, 'Incomplete native differential run');
  }
  if (extra.YI_DRIVER_DIR) assert.match(result.stdout, /independent Yi v1/);
}

try {
  suite('test:native-diff');
  suite('test');
  suite('test:dsh', YI_DRIVER_DIR ? { YI_DRIVER_DIR: realpathSync(YI_DRIVER_DIR) } : {});
  suite('test:sqlite');
  suite('test:packed');
  assert.ok(YI_DRIVER_DIR, 'INCOMPLETE: supply YI_DRIVER_DIR for independent Yi v1 verification');
  console.log('Automated checks passed. Review docs/dsh-compatibility.md and real CLI results separately.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
