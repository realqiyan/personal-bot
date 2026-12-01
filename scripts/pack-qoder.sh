#!/bin/sh
set -eu
cd "$(dirname "$0")/../plugin"
mkdir -p ../lib
archive=$(mktemp ../lib/.qoder-XXXXXX)
trap 'rm -f "$archive"' EXIT
zip -q -X -r - .qoder-plugin skills hooks/qoder.json mcp/qoder.json bin/pbot.sh bin/hook.mjs bin/launch.sh min-cli-version README.md LICENSE DISCLAIMER.md > "$archive"
mv "$archive" ../lib/personal-bot-qoder.zip
