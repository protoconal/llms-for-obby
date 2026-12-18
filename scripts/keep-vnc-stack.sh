#!/usr/bin/env bash
# Watchdog started by start-vnc.sh: restarts Xvfb, fluxbox or x11vnc if any of them exits.
source "$(dirname "${BASH_SOURCE[0]}")/vnc-stack.sh"

while true; do
  ensure_vnc_stack
  sleep 5
done
