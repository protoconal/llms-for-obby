#!/usr/bin/env bash
# Starts the virtual desktop for the devcontainer, one step at a time:
# Xvfb -> fluxbox -> x11vnc -> websockify (noVNC) -> watchdog. Each step waits for the previous one.
set -e

export LLMS_WORKSPACE="$(cd "$(dirname "$0")/.." && pwd)"
source "$LLMS_WORKSPACE/scripts/vnc-stack.sh"

ensure_vnc_stack

if ! port_listening 6080; then
  nohup websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >/tmp/llms-websockify.log 2>&1 </dev/null &
  wait_until "noVNC on port 6080" port_listening 6080
  settle
fi

# The watchdog restarts Xvfb, fluxbox or x11vnc if one exits later, so a crashed fluxbox does not stay dead.
if ! ps -eo args | grep -q '[k]eep-vnc-stack'; then
  nohup bash -c 'exec -a keep-vnc-stack bash "$1"' _ "$LLMS_WORKSPACE/scripts/keep-vnc-stack.sh" >/tmp/llms-vnc-watchdog.log 2>&1 </dev/null &
  settle
fi

for attempt in $(seq 1 30); do
  if port_listening 5900 && port_listening 6080 &&
     process_running fluxbox &&
     curl --silent --fail --max-time 1 http://127.0.0.1:6080/vnc.html >/dev/null 2>&1; then
    exit 0
  fi
  sleep 1
done

echo "VNC startup failed: display=${DISPLAY:-:99}, fluxbox=$(process_running fluxbox && echo up || echo down), port 5900=$(ss -ltn | grep -c '127.0.0.1:5900' || true), port 6080=$(ss -ltn | grep -c '127.0.0.1:6080' || true)" >&2
exit 1
