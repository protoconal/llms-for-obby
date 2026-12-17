#!/usr/bin/env bash
set -e

export DISPLAY="${DISPLAY:-:99}"
export LLMS_WORKSPACE="$(cd "$(dirname "$0")/.." && pwd)"
unset WAYLAND_DISPLAY XDG_SESSION_TYPE

mkdir -p "$LLMS_WORKSPACE/.e2e"
printf 'session.menuFile: %s/.devcontainer/fluxbox-menu\n' "$LLMS_WORKSPACE" > "$LLMS_WORKSPACE/.e2e/fluxbox-init"

if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
  nohup Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp >/tmp/llms-xvfb.log 2>&1 </dev/null &
  sleep 1
fi

if ! ps -eo comm | grep -q '^fluxbox$'; then
  nohup env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE fluxbox -rc "$LLMS_WORKSPACE/.e2e/fluxbox-init" >/tmp/llms-fluxbox.log 2>&1 </dev/null &
  sleep 1
fi

if ! ss -ltn | grep -q '127.0.0.1:5900'; then
  nohup env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE x11vnc -display "$DISPLAY" -localhost -nopw -forever -shared -rfbport 5900 >/tmp/llms-x11vnc.log 2>&1 </dev/null &
fi

if ! ss -ltn | grep -q '127.0.0.1:6080'; then
  nohup websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >/tmp/llms-websockify.log 2>&1 </dev/null &
fi

if ! ps -eo args | grep -q '[k]eep-vnc-stack'; then
  nohup bash -c '
    exec -a keep-vnc-stack bash -c '"'"'
    while true; do
      export DISPLAY=:99
      unset WAYLAND_DISPLAY XDG_SESSION_TYPE
      if ! xdpyinfo -display :99 >/dev/null 2>&1; then
        nohup Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/tmp/llms-xvfb.log 2>&1 </dev/null &
        sleep 2
      fi
      if ! ps -eo comm | grep -q "^fluxbox$"; then
        nohup env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE fluxbox -rc "$LLMS_WORKSPACE/.e2e/fluxbox-init" >/tmp/llms-fluxbox.log 2>&1 </dev/null &
        sleep 1
      fi
      if ! ss -ltn | grep -q "127.0.0.1:5900"; then
        nohup env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE x11vnc -display :99 -localhost -nopw -forever -shared -rfbport 5900 >/tmp/llms-x11vnc.log 2>&1 </dev/null &
      fi
      sleep 5
    done
    '"'"'
  ' >/tmp/llms-vnc-watchdog.log 2>&1 </dev/null &
fi

for attempt in $(seq 1 30); do
  if ss -ltn | grep -q '127.0.0.1:5900' &&
     ss -ltn | grep -q '127.0.0.1:6080' &&
     curl --silent --fail --max-time 1 http://127.0.0.1:6080/vnc.html >/dev/null 2>&1; then
    exit 0
  fi
  sleep 1
done

echo "VNC startup failed: Xvfb=$DISPLAY, port 5900=$(ss -ltn | grep -c '127.0.0.1:5900' || true), port 6080=$(ss -ltn | grep -c '127.0.0.1:6080' || true)" >&2
exit 1
