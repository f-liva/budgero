#!/bin/sh
# Test double for the worker: pops "<code> [outbox_size] [uptime_s]" from <D>/exit-queue,
# writes exit-info, exits with the code. Empty queue = a live worker that waits for TERM.
while [ $# -gt 0 ]; do
  case "$1" in --config-dir) D=$2; shift ;; esac
  shift
done
t=$(date +%s%N)
# busybox date has no %N: fall back to /proc/uptime (10 ms ticks, still a valid lower bound)
[ ${#t} -gt 10 ] || t=$(awk '{ printf "%d0000000\n", $1 * 100 }' /proc/uptime)
echo "$t" >> "$D/launches"
rm -f "$D/exit-info"
line=$(head -n 1 "$D/exit-queue" 2>/dev/null)
if [ -n "$line" ]; then
  sed -i 1d "$D/exit-queue"
  # shellcheck disable=SC2086 # split the queue line into columns on purpose
  set -- $line
  [ "${2:-}" = noinfo ] || printf '{"reason":"test","outbox_size":%s,"uptime_s":%s}' "${2:-0}" "${3:-0}" > "$D/exit-info"
  exit "$1"
fi
trap 'echo term >> "$D/got-term"; exit 143' TERM
while :; do sleep 0.05; done
