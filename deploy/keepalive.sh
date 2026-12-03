#!/usr/bin/env bash
#
# Pings the local panel every few minutes. The request burns a little CPU
# (api/ping?work=1) so an idle Always Free instance is not reclaimed, and it
# doubles as a liveness check for the bot.
#
set -uo pipefail

PORT="${PANEL_PORT:-3000}"
URL="http://127.0.0.1:${PORT}/api/ping?work=1"

if ! curl -fsS --max-time 8 "$URL" >/dev/null 2>&1; then
  echo "keepalive: panel did not answer on ${PORT}"
  exit 0
fi
