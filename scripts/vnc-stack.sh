#!/usr/bin/env bash
# Shared helpers for the devcontainer's virtual desktop (Xvfb, fluxbox, x11vnc). Source this file.

VNC_DISPLAY="${DISPLAY:-:99}"
LLMS_WORKSPACE="${LLMS_WORKSPACE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

# Succeeds when a live process with this command name exists. A zombie keeps its name until its parent reaps it,
# so a plain `ps -eo comm | grep` would report a dead fluxbox as running and it would never be restarted.
process_running() {
  ps -eo stat=,comm= | awk -v name="$1" '$1 !~ /^Z/ && $2 == name { found = 1 } END { exit !found }'
}

port_listening() { ss -ltn | grep -q "127.0.0.1:$1"; }

# Short pause after each step; override with VNC_STEP_DELAY (seconds).
settle() { sleep "${VNC_STEP_DELAY:-1}"; }

# Polls (up to ~10 seconds) until the command succeeds; warns, but does not fail, if it never does.
wait_until() {
  local description="$1"; shift
  for _ in $(seq 1 20); do
    "$@" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "Timed out waiting for $description" >&2
  return 0
}

# Starts whichever of Xvfb, fluxbox and x11vnc is missing. Safe to call repeatedly.
ensure_vnc_stack() {
  export DISPLAY="$VNC_DISPLAY"
  unset WAYLAND_DISPLAY XDG_SESSION_TYPE
  mkdir -p "$LLMS_WORKSPACE/.e2e"

  # Each step waits for the previous one to be ready, then pauses briefly so the processes start in order.
  if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
    nohup Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp >/tmp/llms-xvfb.log 2>&1 </dev/null &
    wait_until "the X display $DISPLAY" xdpyinfo -display "$DISPLAY"
    settle
  fi

  if ! process_running fluxbox; then
    # Written only when starting fluxbox, which saves its own settings into this file while it runs.
    # The overlay drops the theme's wallpaper (no wallpaper tool is installed, so fbsetbg pops up an error dialog)
    # and rootCommand paints a plain background instead.
    printf 'background: none\n' > "$LLMS_WORKSPACE/.e2e/fluxbox-overlay"
    printf 'session.menuFile: %s/.devcontainer/fluxbox-menu\nsession.styleOverlay: %s/.e2e/fluxbox-overlay\nsession.screen0.rootCommand: xsetroot -solid "#2b2b2b"\n' \
      "$LLMS_WORKSPACE" "$LLMS_WORKSPACE" > "$LLMS_WORKSPACE/.e2e/fluxbox-init"
    nohup fluxbox -rc "$LLMS_WORKSPACE/.e2e/fluxbox-init" >/tmp/llms-fluxbox.log 2>&1 </dev/null &
    wait_until "fluxbox" process_running fluxbox
    settle
  fi

  if ! ss -ltn | grep -q '127.0.0.1:5900'; then
    nohup x11vnc -display "$DISPLAY" -localhost -nopw -forever -shared -rfbport 5900 >/tmp/llms-x11vnc.log 2>&1 </dev/null &
    wait_until "x11vnc on port 5900" port_listening 5900
    settle
  fi
}
