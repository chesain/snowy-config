#!/bin/sh
# Launcher for snowy's herdr plugin. herdr runs plugin commands from this folder
# (adapters/herdr-plugin), so the repo is two levels up. bin/snowy checks the Node version.
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
snowy="$here/../../bin/snowy"
if [ "${1:-}" = "herdr-open-tree" ]; then
  # open the tree pane as a split to the right of the focused pane
  exec "${HERDR_BIN_PATH:-herdr}" plugin pane open --plugin snowy --entrypoint tree --placement split --direction right
fi
exec "$snowy" "$@"
