#!/bin/sh
# In-container supervisor for the headless worker (spec 7.6). Lazycat ignores `restart:`,
# so this loop relaunches the worker on rebuild codes, keeps rebuilds.log (sole writer),
# enforces the 24 h budgets and, while down, serves /healthz 503 + /v1/status via busybox httpd.
# Usage: entrypoint.sh [--config-dir D] [--backoff-ms N] [--worker CMD] [--port P] [--cgi-dir C] [-- worker-args...]

D=/lzcapp/var/headless
BACKOFF_MS=5000
WORKER='node /app/dist/headless.mjs'
PORT=''
CGI_DIR=/app/cgi
BACKOFF_CAP_MS=300000
MAX_CONSECUTIVE_78=20
REBUILD_BUDGET=20
RESTORE_BUDGET=50
LONG_UPTIME_S=600

while [ $# -gt 0 ]; do
  case "$1" in
    --config-dir) D=$2; shift 2 ;;
    --backoff-ms) BACKOFF_MS=$2; shift 2 ;;
    --worker) WORKER=$2; shift 2 ;;
    --port) PORT=$2; shift 2 ;;
    --cgi-dir) CGI_DIR=$2; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
if [ -z "$PORT" ]; then # down mode listens where the worker would: config.json "port", else 8787
  PORT=$(node -e 'try{const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).port;if(Number.isInteger(p)&&p>=1&&p<=65535)console.log(p)}catch{}' "$D/config.json" 2>/dev/null)
  PORT=${PORT:-8787}
fi
LOG="$D/rebuilds.log"
STATE="$D/supervisor-state"
export HEADLESS_CONFIG_DIR="$D"

child=''
child_is_worker=0
consecutive_78=0

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

log() { # msg code reason
  printf '{"ts":"%s","level":"info","msg":"supervisor %s","code":%s,"reason":"%s"}\n' "$(now_iso)" "$1" "${2:-null}" "$3"
}

json_int() { # json key -> integer value, 0 when absent
  v=$(printf '%s' "$1" | sed -n "s/.*\"$2\":\(-\{0,1\}[0-9][0-9]*\).*/\1/p")
  echo "${v:-0}"
}

# Sets reason / outbox / uptime / has_info from <D>/exit-info (the worker clears it at start).
read_exit_info() {
  reason=unknown outbox=0 uptime=0 has_info=0
  [ -f "$D/exit-info" ] || return 0
  j=$(cat "$D/exit-info" 2>/dev/null)
  has_info=1
  r=$(printf '%s' "$j" | sed -n 's/.*"reason":"\([^"\\]*\)".*/\1/p')
  [ -n "$r" ] && reason=$r
  outbox=$(json_int "$j" outbox_size)
  uptime=$(json_int "$j" uptime_s)
}

append_log() { # code — one JSON line per child exit
  printf '{"ts":"%s","code":%s,"reason":"%s","outbox_size":%s}\n' "$(now_iso)" "$1" "$reason" "$outbox" >> "$LOG"
}

# Records of <code> in the last 24 h of rebuilds.log. A 75 whose previous record is
# 75/76/77 with outbox_size > 0 is not counted. Malformed lines are skipped.
# shortcut: relies on our own fixed key order (ts, code, ...); a hand-edited line in another order is skipped.
count_budget() {
  cutoff=$(date -u -d "@$(( $(date +%s) - 86400 ))" +%Y-%m-%dT%H:%M:%SZ)
  [ -f "$LOG" ] || { echo 0; return; }
  awk -v code="$1" -v cutoff="$cutoff" '
    !/^\{"ts":"[0-9][0-9][0-9][0-9]-[^"]*","code":-?[0-9]+,.*\}$/ { next }
    {
      ts = $0; sub(/^\{"ts":"/, "", ts); sub(/".*/, "", ts)
      c = $0; sub(/^[^,]*,"code":/, "", c); sub(/,.*/, "", c); c += 0
      o = 0; if (match($0, /"outbox_size":-?[0-9]+/)) o = substr($0, RSTART + 14, RLENGTH - 14) + 0
      dup = (c == 75 && (pc == 75 || pc == 76 || pc == 77) && po > 0)
      if (c == code && ts >= cutoff && !dup) n++
      pc = c; po = o
    }
    END { print n + 0 }' "$LOG"
}

# Keeps rebuilds.log lines from the last 30 days (malformed dropped); rewrites tmp -> fsync -> rename only when a line goes.
trim_log() {
  rm -f "$LOG".tmp-* # leftover from a crash mid-trim
  [ -f "$LOG" ] || return 0
  node -e '
    const fs = require("fs"), p = process.argv[1];
    const lines = fs.readFileSync(p, "utf8").split("\n"); if (lines[lines.length - 1] === "") lines.pop();
    const cut = Date.now() - 30 * 86400000;
    const kept = lines.filter((l) => { try { return Date.parse(JSON.parse(l).ts) >= cut; } catch { return false; } });
    if (kept.length === lines.length) process.exit(0);
    const t = p + ".tmp-" + process.pid, fd = fs.openSync(t, "w");
    fs.writeSync(fd, kept.map((l) => l + "\n").join("")); fs.fsyncSync(fd); fs.closeSync(fd);
    fs.renameSync(t, p);
  ' "$LOG" 2>/dev/null || log "rebuilds.log trim failed" null trim_failed
}

sleep_ms() {
  [ "$1" -gt 0 ] || return 0
  sleep "$(( $1 / 1000 )).$(printf %03d $(( $1 % 1000 )))" &
  child=$! child_is_worker=0
  wait "$child"
  child=''
}

backoff_ms() { # n consecutive 78s before this one -> min(BACKOFF_MS * 2^n, cap)
  ms=$BACKOFF_MS i=0
  while [ "$i" -lt "$1" ] && [ "$ms" -lt "$BACKOFF_CAP_MS" ]; do ms=$(( ms * 2 )); i=$(( i + 1 )); done
  [ "$ms" -gt "$BACKOFF_CAP_MS" ] && ms=$BACKOFF_CAP_MS
  echo "$ms"
}

# Sets `action` (relaunch | down | exit) and `why` for exit code $1; `delay` for relaunches.
decide() {
  delay=0 why=$reason
  [ "$uptime" -ge "$LONG_UPTIME_S" ] && consecutive_78=0
  case "$1" in
    75|76|77)
      action=relaunch
      if [ "$1" = 75 ] && [ "$(count_budget 75)" -gt "$REBUILD_BUDGET" ]; then action=down why=rebuild_storm; fi
      if [ "$1" = 77 ] && [ "$(count_budget 77)" -gt "$RESTORE_BUDGET" ]; then action=down why=restore_storm; fi
      ;;
    78)
      consecutive_78=$(( consecutive_78 + 1 ))
      if [ "$consecutive_78" -ge "$MAX_CONSECUTIVE_78" ]; then
        action=down why=bootstrap_retries_exhausted
      else
        action=relaunch delay=$(backoff_ms $(( consecutive_78 - 1 )))
      fi
      ;;
    143) action='exit' ;;
    *)
      action=down
      [ "$has_info" = 1 ] || why="worker_exit_$1"
      ;;
  esac
}

httpd_cmd() {
  if command -v busybox-extras >/dev/null 2>&1; then echo 'busybox-extras httpd'
  elif busybox httpd --help >/dev/null 2>&1; then echo 'busybox httpd'
  fi
}

# Stays down until TERM: writes supervisor-state and serves it through the CGI scripts.
serve_down() {
  printf '{"state":"halted","reason":"%s"}\n' "$1" > "$STATE"
  log "staying down" "$2" "$1"
  home=$(mktemp -d)
  ln -s "$CGI_DIR" "$home/cgi-bin"
  # busybox httpd only runs CGI under /cgi-bin/, so the public paths self-proxy there.
  printf 'P:/healthz:http://127.0.0.1:%s/cgi-bin/healthz.cgi\nP:/v1/status:http://127.0.0.1:%s/cgi-bin/status.cgi\n' \
    "$PORT" "$PORT" > "$home/httpd.conf"
  cmd=$(httpd_cmd)
  if [ -n "$cmd" ]; then
    $cmd -f -p "$PORT" -h "$home" -c "$home/httpd.conf" &
  else
    log "busybox httpd not found, down without HTTP" "$2" "$1"
    sleep 1000000000 &
  fi
  child=$! child_is_worker=0
  wait "$child"
  log "httpd exited" "$?" "$1"
  while :; do sleep 1000000000 & child=$!; wait "$child"; done
}

on_term() {
  if [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null
    wait "$child"
    code=$?
    if [ "$child_is_worker" = 1 ]; then read_exit_info; append_log "$code"; fi
  fi
  log "terminated" 143 signal
  exit 143
}
trap on_term TERM INT

rm -f "$STATE" # a storm is not sticky across container restarts; rebuilds.log is the memory

while :; do
  trim_log
  log "launching worker" null start
  # $WORKER is a command line, split on purpose.
  $WORKER --config-dir "$D" "$@" &
  child=$! child_is_worker=1
  wait "$child"
  code=$?
  child='' child_is_worker=0
  read_exit_info
  append_log "$code"
  decide "$code"
  case "$action" in
    exit) log "worker exited 143, exiting" "$code" "$why"; exit 143 ;;
    down) serve_down "$why" "$code" ;;
    relaunch)
      log "relaunching worker" "$code" "$why"
      sleep_ms "$delay"
      ;;
  esac
done
