#!/bin/sh
set -eu

state_root="${RENDER_STATE_ROOT:-/var/data}"
install -d -m 700 -o cloak -g cloak \
  "$state_root" \
  "$state_root/bridge" \
  "$state_root/browser-profiles" \
  "$state_root/knowledge" \
  "$state_root/vector_store"

exec gosu cloak xvfb-run -a -s "-screen 0 1920x1080x24 -nolisten tcp" node start-dashboard.cjs
