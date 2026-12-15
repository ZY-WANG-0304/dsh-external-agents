#!/bin/sh
# Start the real RC1 resolver without either workspace loader hook.
set -eu
: "${DSH_MODULES_DIR:?set DSH_MODULES_DIR to the installed RC1 node_modules}"
export DSH_MODULES_DIR="$(cd "$DSH_MODULES_DIR" && pwd -P)"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
mkdir "$root/tests" "$root/scripts" "$root/packed"
ln -s "$DSH_MODULES_DIR" "$root/node_modules"
cp tests/bundle-boot.test.mjs "$root/tests/"
cp scripts/link-profile.mjs "$root/scripts/"
for dir in packages/*; do
  npm pack "./$dir" --ignore-scripts --pack-destination "$root/packed" --silent
done
DSH_HOME="$root/home" DSH_PACKED_SUITE="$root/packed" node --test --test-name-pattern='^DSH app-boot' "$root/tests/bundle-boot.test.mjs"
test -f "$root/packed/boot-ok" || { echo 'Packed boot test did not run' >&2; exit 1; }
