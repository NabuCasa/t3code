#!/bin/bash
# Run after apps/server build:exe with the matching Node version.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./apps/server/package.json").version')
archive="t3-$version-linux-x64.tar.gz"
base="https://github.com/pingdotgg/t3code/releases/download/v$version"
out="$PWD/apps/desktop/dist-electron"
binary="$PWD/apps/server/dist-exe/t3"
mkdir -p "$out"
temp=$(mktemp -d "$out/.guest-XXXXXX")
trap 'rm -rf "$temp"' EXIT
cd "$temp"
curl -fsSL "$base/SHA256SUMS" -o sums
curl -fsSL "$base/$archive" -o "$archive"
sha256sum --check --ignore-missing sums
mkdir runtime
tar -xzf "$archive" --strip-components=1 -C runtime
cp "$binary" runtime/t3
patchelf --set-rpath '$ORIGIN/lib' runtime/t3
test "$(runtime/t3 --version)" = "t3 v$version"
tar -C runtime -cf - . | gzip -1 >"$temp/guest.tar.gz"
mv "$temp/guest.tar.gz" "$out/guest.tar.gz"
