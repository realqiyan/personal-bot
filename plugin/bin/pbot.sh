#!/bin/sh
export PBOT_PLUGIN_VERSION=0.4.1
if pbot --at-least 0.4.1 </dev/null >/dev/null 2>&1; then exec pbot "$@"; fi
exec npx --yes --ignore-scripts --prefer-offline "personal-bot@>=0.4.1" "$@"
