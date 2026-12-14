#!/bin/sh
# Compare the maintained copy and optionally preview a three-way upgrade.
set -eu
root=$(CDPATH= cd "$(dirname "$0")/.." && pwd)
base="$root/upstream/dsh-agent-loop/index.js"
local_loop="$root/packages/dsh-hybrid-agent-loop/src/loop.mjs"
diff_files() {
  git diff --no-index --no-ext-diff --no-color -- "$1" "$2" || [ "$?" -eq 1 ]
}
if [ "$#" -eq 0 ]; then
  diff_files "$base" "$local_loop"
  exit
fi
[ "$#" -eq 1 ] || { echo 'Expected an unpacked dsh-agent-loop directory' >&2; exit 2; }
pkg=$(CDPATH= cd -- "$1" && pwd)
node --input-type=module - "$pkg/package.json" <<'JS'
import { readFileSync } from 'node:fs';
const { name, version } = JSON.parse(readFileSync(process.argv[2]));
if (name !== '@deepseek-ai/dsh-agent-loop' || !version) throw Error('Unexpected upstream package');
console.log(name, version);
JS
next="$pkg/lib/index.js"
test -s "$next" && test -s "$pkg/LICENSE" || { echo 'Missing upstream code or license' >&2; exit 2; }
out=$(mktemp -d "${TMPDIR:-/tmp}/loop-review.XXXXXXXX")
echo "$out"
diff_files "$base" "$local_loop" > "$out/custom.diff"
diff_files "$base" "$next" > "$out/upstream.diff"
diff_files "$root/packages/dsh-hybrid-agent-loop/LICENSE.deepseek" "$pkg/LICENSE" > "$out/license.diff"
git merge-file --diff3 -p -L Hybrid -L Base -L Upstream "$local_loop" "$base" "$next" > "$out/candidate.mjs" || {
  echo 'Merge failed or conflicted. Inspect candidate.mjs before proceeding.' >&2
  exit 1
}
diff_files "$next" "$out/candidate.mjs" > "$out/result.diff"
node --check "$out/candidate.mjs"
