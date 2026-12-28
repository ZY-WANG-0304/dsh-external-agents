#!/bin/sh
# Start the real RC1 resolver without either workspace loader hook.
set -eu
: "${DSH_MODULES_DIR:?set DSH_MODULES_DIR to the installed RC1 node_modules}"
export DSH_MODULES_DIR="$(cd "$DSH_MODULES_DIR" && pwd -P)"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/tests" "$root/scripts" "$root/packed"
cp tests/bundle-boot.test.mjs "$root/tests/"
cp scripts/link-profile.mjs "$root/scripts/"
for dir in packages/* tests/fixtures/text-driver; do
  npm pack "./$dir" --ignore-scripts --pack-destination "$root/packed" --silent
done
mkdir -p "$root/check/node_modules/dsh-hybrid-agent-loop" "$root/check/node_modules/dsh-test-text-driver"
for pkg in dsh-hybrid-agent-loop dsh-test-text-driver; do
  tar -xzf "$root/packed/$pkg"-*.tgz -C "$root/check/node_modules/$pkg" --strip-components=1
done
cp tests/fixtures/packed-driver.mjs "$root/check/"
(cd "$root/check" && node --test packed-driver.mjs)
ln -s "$DSH_MODULES_DIR" "$root/node_modules"
DSH_HOME="$root/home" DSH_PACKED_SUITE="$root/packed" node --test --test-name-pattern='^DSH (app-boot|web-app bridges)' "$root/tests/bundle-boot.test.mjs"
test -f "$root/packed/boot-ok" || { echo 'Packed boot test did not run' >&2; exit 1; }
test -f "$root/packed/web-ok" || { echo 'Packed Web test did not run' >&2; exit 1; }
