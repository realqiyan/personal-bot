#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
prefix=$(npm prefix --global)
pack_dir=$(mktemp -d)
trap 'rm -rf "$pack_dir"' EXIT

archive=$(node scripts/pack-dev.mjs "$pack_dir")
npm install --global --no-audit --no-fund "$pack_dir/$archive"

pbot="$prefix/bin/pbot"
installed=$("$pbot" --version)
if [ "personal-bot-$installed.tgz" != "$archive" ]; then
  echo "开发包为 $archive，实际安装版本为 $installed。" >&2
  exit 1
fi
printf '\npbot %s\n%s\n' "$installed" "$pbot"
