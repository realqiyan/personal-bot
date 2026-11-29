#!/bin/sh
set -eu
cd "$(dirname "$0")/../plugin"
mkdir -p ../lib
archive=$(mktemp ../lib/.qoder-XXXXXX)
trap 'rm -f "$archive"' EXIT
zip -q -X -r - .qoder-plugin hooks/qoder.json mcp/qoder.json bin/pbot.sh bin/launch.sh min-cli-version skills/manage README.md LICENSE DISCLAIMER.md > "$archive"
mv "$archive" ../lib/personal-bot-qoder.zip
