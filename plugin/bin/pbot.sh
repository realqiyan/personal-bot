#!/bin/sh
set -eu
bin_dir=$(dirname "$0")
if [ "${1:-}" = "plugin" ] && [ "${3:-}" = "hook" ] && [ "$#" -eq 3 ]; then
  exec node "$bin_dir/hook.mjs" "$2"
fi
IFS= read -r PBOT_PLUGIN_VERSION < "$bin_dir/../min-cli-version"
export PBOT_PLUGIN_VERSION
exec sh "$bin_dir/launch.sh" "$@"
