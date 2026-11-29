#!/bin/sh
bin_dir=$(dirname "$0")
if [ -f "$bin_dir/../lib/extension/cli.js" ]; then
  exec node "$bin_dir/pbot.mjs" "$@"
fi
exec sh "$bin_dir/../plugin/bin/pbot.sh" "$@"
