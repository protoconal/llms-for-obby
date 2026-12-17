#!/usr/bin/env bash
set -e

export DISPLAY="${DISPLAY:-:99}"
unset WAYLAND_DISPLAY XDG_SESSION_TYPE

if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
  nohup Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp >/tmp/llms-xvfb.log 2>&1 </dev/null &
  sleep 1
fi

if ! ps -eo cmd | grep -q '[f]luxbox'; then
  nohup env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE fluxbox >/tmp/llms-fluxbox.log 2>&1 </dev/null &
  sleep 1
fi

if ! curl --silent --fail --max-time 1 http://127.0.0.1:6080/vnc.html >/dev/null 2>&1; then
  nohup env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE x11vnc -display "$DISPLAY" -localhost -nopw -forever -shared -rfbport 5900 >/tmp/llms-x11vnc.log 2>&1 </dev/null &
  nohup websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >/tmp/llms-websockify.log 2>&1 </dev/null &
fi
