#!/bin/sh
# GET /healthz while the supervisor is down: always 503 (spec 7.3).
printf 'Status: 503 Service Unavailable\r\n'
exec sh "$(dirname "$0")/status.cgi" --body
