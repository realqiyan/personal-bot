#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
prefix=$(npm prefix --global)
version=$(node -p 'require("./package.json").version + "-dev"')
pack_dir=$(mktemp -d)
trap 'rm -rf "$pack_dir"' EXIT

node scripts/pack-dev.mjs "$pack_dir"
npm install --global --no-audit --no-fund "$pack_dir/personal-bot-$version.tgz"

pbot="$prefix/bin/pbot"
installed=$("$pbot" --version)
if [ "$installed" != "$version" ]; then
  echo "预期版本为 $version，实际安装版本为 $installed。" >&2
  exit 1
fi
printf '\npbot %s\n%s\n' "$installed" "$pbot"
