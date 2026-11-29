#!/bin/sh
set -eu
bin_dir=$(dirname "$0")
IFS= read -r PBOT_PLUGIN_VERSION < "$bin_dir/../min-cli-version"
export PBOT_PLUGIN_VERSION
exec sh "$bin_dir/launch.sh" "$@"
