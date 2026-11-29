#!/bin/sh
set -eu
if pbot --at-least "$PBOT_PLUGIN_VERSION" </dev/null >/dev/null 2>&1; then
  exec pbot "$@"
fi
exec npx --yes --ignore-scripts --prefer-offline --package="personal-bot@>=$PBOT_PLUGIN_VERSION" -- sh -c 'if pbot --at-least "$PBOT_PLUGIN_VERSION" </dev/null >/dev/null 2>&1; then
  exec pbot "$@"
fi
printf "Personal Bot requires pbot >= %s.\n" "$PBOT_PLUGIN_VERSION" >&2
exit 1' pbot "$@"
