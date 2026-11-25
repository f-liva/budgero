#!/bin/sh
# GET /v1/status while the supervisor is down: 200 + supervisor-state, no bearer (spec 7.3).
# `--body` (from healthz.cgi) skips the status line.
[ "$1" = --body ] || printf 'Status: 200 OK\r\n'
printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n'
cat "${HEADLESS_CONFIG_DIR:-/lzcapp/var/headless}/supervisor-state" 2>/dev/null || echo '{"state":"halted","reason":"unknown"}'
