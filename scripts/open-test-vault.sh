#!/usr/bin/env bash
set -e

cd "$(dirname "$0")/.."
mkdir -p .e2e
umask 077
exec 9>.e2e/obsidian-launch.lock
if ! flock -n 9; then
  xmessage "The Obsidian test vault is already running."
  exit 1
fi
if pgrep -f '^node scripts/obsidian-e2e.mjs' >/dev/null; then
  xmessage "The Obsidian test vault is already running."
  exit 1
fi
if ! { npm run build && node scripts/obsidian-e2e.mjs; } >>.e2e/obsidian-launch.log 2>&1; then
  xmessage "Obsidian failed to start. See .e2e/obsidian-launch.log."
  exit 1
fi
