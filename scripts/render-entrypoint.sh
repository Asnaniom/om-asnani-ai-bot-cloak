#!/bin/sh
set -eu

state_root="${RENDER_STATE_ROOT:-/var/data}"
export BRIDGE_DATA_DIR="${BRIDGE_DATA_DIR:-$state_root/bridge}"
export BROWSER_PROFILE_DIR="${BROWSER_PROFILE_DIR:-$state_root/browser-profiles}"
export KNOWLEDGE_DIR="${KNOWLEDGE_DIR:-$state_root/knowledge}"
export VECTOR_STORE_PATH="${VECTOR_STORE_PATH:-$state_root/vector_store}"
export WEBINAR_MESSAGES_PATH="${WEBINAR_MESSAGES_PATH:-$state_root/webinar_messages.yaml}"
export WEBINAR_STATE_PATH="${WEBINAR_STATE_PATH:-$state_root/webinar_messages_state.json}"
install -d -m 700 -o cloak -g cloak \
  "$state_root" \
  "$state_root/bridge" \
  "$state_root/browser-profiles" \
  "$state_root/knowledge" \
  "$state_root/vector_store"

display_number="${XVFB_DISPLAY_NUMBER:-99}"
display=":${display_number}"
socket="/tmp/.X11-unix/X${display_number}"
gosu cloak Xvfb "$display" -screen 0 1920x1080x24 -nolisten tcp -ac &
xvfb_pid=$!

tries=50
while [ ! -S "$socket" ] && [ "$tries" -gt 0 ]; do
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    echo "Xvfb exited before its display socket became ready" >&2
    exit 1
  fi
  tries=$((tries - 1))
  sleep 0.1
done
if [ ! -S "$socket" ]; then
  echo "Xvfb display socket was not ready after 5 seconds" >&2
  kill "$xvfb_pid" 2>/dev/null || true
  exit 1
fi

gosu cloak env DISPLAY="$display" node start-dashboard.cjs &
node_pid=$!
shutdown() {
  kill -TERM "$node_pid" 2>/dev/null || true
  wait "$node_pid" 2>/dev/null || true
  kill -TERM "$xvfb_pid" 2>/dev/null || true
  wait "$xvfb_pid" 2>/dev/null || true
}
trap shutdown INT TERM
set +e
wait "$node_pid"
status=$?
set -e
kill -TERM "$xvfb_pid" 2>/dev/null || true
wait "$xvfb_pid" 2>/dev/null || true
exit "$status"
