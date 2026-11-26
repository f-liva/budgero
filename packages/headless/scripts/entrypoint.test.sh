#!/usr/bin/env bash
# Tests for entrypoint.sh with stub-worker.sh. Run: bash scripts/entrypoint.test.sh
# SH=<shell> picks the shell that runs entrypoint.sh (default sh). HTTP assertions run only
# when busybox httpd is available (busybox-extras or a busybox with the httpd applet).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SH=${SH:-sh}
if command -v busybox-extras >/dev/null 2>&1 || busybox httpd --help >/dev/null 2>&1; then HAS_BUSYBOX=1; else HAS_BUSYBOX=0; fi
T='' SUP='' NAME=''

cleanup() {
  [ -n "$SUP" ] && kill -TERM "$SUP" 2>/dev/null && wait "$SUP" 2>/dev/null
  pkill -f "stub-worker.sh --config-dir $T/" 2>/dev/null
  [ -n "$T" ] && rm -rf "$T"
  SUP='' T=''
}
trap cleanup EXIT

fail() {
  echo "FAIL [$NAME]: $*" >&2
  [ -f "$T/out.log" ] && sed 's/^/  sup> /' "$T/out.log" >&2
  [ -f "$D/rebuilds.log" ] && sed 's/^/  log> /' "$D/rebuilds.log" >&2
  exit 1
}

begin() {
  cleanup
  NAME=$1
  T=$(mktemp -d)
  D=$T/cfg
  mkdir -p "$D"
  PORT=$(( 20000 + RANDOM % 20000 ))
}

start_sup() { # extra entrypoint args
  "$SH" "$HERE/entrypoint.sh" --config-dir "$D" --backoff-ms 10 --worker "sh $HERE/stub-worker.sh" \
    --port "$PORT" --cgi-dir "$HERE" "$@" >> "$T/out.log" 2>&1 &
  SUP=$!
}

stop_sup() { # sets RC to the supervisor exit code
  kill -TERM "$SUP" 2>/dev/null
  wait "$SUP"
  RC=$?
  SUP=''
}

wait_for() { # cmd... ; polls 10 s
  local i
  for i in $(seq 200); do "$@" && return 0; sleep 0.05; done
  return 1
}

launches() { [ -f "$D/launches" ] && wc -l < "$D/launches" | tr -d ' ' || echo 0; }
launched() { [ "$(launches)" -ge "$1" ]; }
halted() { grep -q '"state":"halted"' "$D/supervisor-state" 2>/dev/null; }
queue() { printf '%s\n' "$@" >> "$D/exit-queue"; }
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
prefill() { # n code [outbox_size] [age_s]
  local i ts
  ts=$(iso $(( $(date +%s) - ${4:-60} )))
  for i in $(seq "$1"); do
    printf '{"ts":"%s","code":%s,"reason":"prefill","outbox_size":%s}\n' "$ts" "$2" "${3:-0}" >> "$D/rebuilds.log"
  done
}

expect_halted() { # reason
  wait_for halted || fail "supervisor did not stay down (expected $1)"
  grep -q "\"reason\":\"$1\"" "$D/supervisor-state" || fail "supervisor-state: want reason $1, got $(cat "$D/supervisor-state")"
  local n
  n=$(launches); sleep 0.3
  [ "$(launches)" = "$n" ] || fail "worker relaunched while down"
  kill -0 "$SUP" 2>/dev/null || fail "supervisor exited instead of staying down"
  local out
  out=$(HEADLESS_CONFIG_DIR=$D sh "$HERE/healthz.cgi")
  printf '%s' "$out" | grep -q '^Status: 503' || fail "healthz.cgi not 503: $out"
  printf '%s' "$out" | grep -q "{\"state\":\"halted\",\"reason\":\"$1\"}" || fail "healthz.cgi body: $out"
  out=$(HEADLESS_CONFIG_DIR=$D sh "$HERE/status.cgi")
  printf '%s' "$out" | grep -q '^Status: 200' || fail "status.cgi not 200: $out"
  printf '%s' "$out" | grep -q "{\"state\":\"halted\",\"reason\":\"$1\"}" || fail "status.cgi body: $out"
  if [ "$HAS_BUSYBOX" = 1 ]; then
    expect_http /healthz 503 "$1"
    expect_http /v1/status 200 "$1"
  fi
}

http_get() { # path -> "<status> <body>"
  if command -v curl >/dev/null 2>&1; then
    curl -s -o "$T/body" -w '%{http_code}' "http://127.0.0.1:$PORT$1" 2>/dev/null
    printf ' '; cat "$T/body" 2>/dev/null
  else # busybox wget drops the body of an error response: speak HTTP/1.0 over nc
    printf 'GET %s HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n' "$1" | nc 127.0.0.1 "$PORT" 2>/dev/null | tr -d '\r' \
      | awk 'NR == 1 { printf "%s ", $2; next } body { print } /^$/ { body = 1 }'
  fi
}

expect_http() { # path status reason
  local r='' i
  for i in $(seq 40); do r=$(http_get "$1"); case "$r" in "$2 "*) break ;; esac; sleep 0.1; done
  case "$r" in "$2 "*"\"reason\":\"$3\""*) ;; *) fail "GET $1: want $2 with reason $3, got '$r'" ;; esac
}

expect_live() { # n launches, supervisor alive, not halted
  wait_for launched "$1" || fail "want $1 launches, got $(launches)"
  sleep 0.2
  [ "$(launches)" = "$1" ] || fail "want exactly $1 launches, got $(launches)"
  halted && fail "unexpected halt: $(cat "$D/supervisor-state")"
  kill -0 "$SUP" 2>/dev/null || fail "supervisor died"
}

log_count() { grep -c "\"code\":$1," "$D/rebuilds.log" 2>/dev/null || true; }

# ---------------------------------------------------------------------------

begin "75 => relaunch, log line {code:75}"
queue "75 3"
start_sup
expect_live 2
[ "$(wc -l < "$D/rebuilds.log")" -eq 1 ] || fail "want 1 log line"
grep -Eq '^\{"ts":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z","code":75,"reason":"test","outbox_size":3\}$' "$D/rebuilds.log" \
  || fail "bad log line: $(cat "$D/rebuilds.log")"
echo "ok - $NAME"

begin "1 => stays down, /healthz 503"
queue 1
start_sup
expect_halted test
[ "$(log_count 1)" = 1 ] || fail "want one code 1 record"
stop_sup; [ "$RC" = 143 ] || fail "halted supervisor: TERM exit $RC, want 143"
echo "ok - $NAME"

begin "137 without exit-info => worker_exit_137"
queue "137 noinfo"
start_sup
expect_halted worker_exit_137
grep -q '"code":137,"reason":"unknown","outbox_size":0}' "$D/rebuilds.log" || fail "want an unknown record"
echo "ok - $NAME"
begin "20x 78 => bootstrap_retries_exhausted"
for i in $(seq 20); do queue 78; done
start_sup --backoff-ms 0
expect_halted bootstrap_retries_exhausted
[ "$(launches)" = 20 ] || fail "want 20 launches, got $(launches)"
[ "$(log_count 78)" = 20 ] || fail "want 20 records of 78"
echo "ok - $NAME"

begin "19x 78 => still relaunching"
for i in $(seq 19); do queue 78; done
start_sup --backoff-ms 0
expect_live 20
echo "ok - $NAME"

begin "78 x3 with backoff-ms 10 => delays >=10,20,40 ms"
queue 78 78 78
start_sup --backoff-ms 10
expect_live 4
mapfile -t L < "$D/launches"
for i in 1 2 3; do
  gap=$(( (L[i] - L[i-1]) / 1000000 ))
  want=$(( 10 * (1 << (i - 1)) ))
  [ "$gap" -ge "$want" ] || fail "delay $i = ${gap}ms, want >= ${want}ms"
done
echo "ok - $NAME"

begin "uptime_s >= 600 resets the consecutive-78 count"
for i in $(seq 19); do queue 78; done
queue "78 0 600"
for i in $(seq 18); do queue 78; done
start_sup --backoff-ms 0
expect_live 39
echo "ok - $NAME"

begin "21 x 75 within 24 h => rebuild_storm (20th still relaunches)"
prefill 5 75 0 $(( 2 * 86400 ))   # older than 24 h: not counted
prefill 19 75
queue 75 75
start_sup
expect_halted rebuild_storm
[ "$(launches)" = 2 ] || fail "want 2 launches (20th relaunched, 21st halted), got $(launches)"
echo "ok - $NAME"

begin "retention: 31-day line gone, 29-day stays, 75 storm count unchanged"
prefill 1 1 0 $(( 31 * 86400 ))
prefill 1 1 0 $(( 29 * 86400 ))
printf 'garbage\n' >> "$D/rebuilds.log"
prefill 75 75
queue 75
start_sup
expect_halted rebuild_storm
[ "$(grep -c "\"reason\":\"prefill\"" "$D/rebuilds.log")" = 76 ] || fail "want 76 prefill lines left (29 d + 75 recent), got $(grep -c prefill "$D/rebuilds.log")"
[ "$(grep -c "garbage" "$D/rebuilds.log")" = 0 ] || fail "malformed line survived the trim"
[ "$(log_count 75)" = 76 ] || fail "want 76 code-75 records (75 prefill + 1 new), got $(log_count 75)"
echo "ok - $NAME"

begin "75 after {code:75, outbox_size:1} not counted"
prefill 19 75
prefill 1 75 1
queue 75
start_sup
expect_live 2
echo "ok - $NAME"

begin "51 x 77 => restore_storm (50th still relaunches)"
prefill 49 77
queue 77 77
start_sup
expect_halted restore_storm
[ "$(launches)" = 2 ] || fail "want 2 launches, got $(launches)"
echo "ok - $NAME"

begin "a garbage line in rebuilds.log does not stop counting"
prefill 10 75
printf 'not json at all\n{"ts":"2026-11-25T10:00:00Z","code":75,"rea\n' >> "$D/rebuilds.log"
prefill 10 75
queue 75
start_sup
expect_halted rebuild_storm
echo "ok - $NAME"

begin "TERM to supervisor => child gets TERM, supervisor exit 143"
start_sup
expect_live 1
stop_sup
[ "$RC" = 143 ] || fail "supervisor exit $RC, want 143"
[ -f "$D/got-term" ] || fail "child did not receive TERM"
pgrep -f "stub-worker.sh --config-dir $D" >/dev/null && fail "child still running"
echo "ok - $NAME"

begin "143 from the child => supervisor exits 143"
queue 143
start_sup
wait "$SUP"; rc=$?; SUP=''
[ "$rc" = 143 ] || fail "supervisor exit $rc, want 143"
[ "$(log_count 143)" = 1 ] || fail "want a 143 record"
echo "ok - $NAME"

begin "renaming rebuilds.log and restarting clears the storm"
prefill 20 75
queue 75
start_sup
expect_halted rebuild_storm
stop_sup; [ "$RC" = 143 ] || fail "TERM exit $RC"
mv "$D/rebuilds.log" "$D/rebuilds.log.storm"
queue 75
start_sup
wait_for launched 3 || fail "worker not relaunched after restart"
[ -f "$D/supervisor-state" ] && fail "supervisor-state survived the restart"
expect_live 3
echo "ok - $NAME"

begin "down-mode port follows config.json port"
mkdir -p "$T/tmp"
conf_port() { sed -n 's#^P:/healthz:http://127.0.0.1:\([0-9]*\)/.*#\1#p' "$T"/tmp/*/httpd.conf 2>/dev/null | head -n 1; }
down_port() { # [entrypoint args] -> port written to httpd.conf (no --port unless given)
  rm -rf "$T/tmp"; mkdir -p "$T/tmp"; rm -f "$D/supervisor-state" "$D/exit-queue" "$D/launches"
  queue 1
  TMPDIR=$T/tmp "$SH" "$HERE/entrypoint.sh" --config-dir "$D" --backoff-ms 10 --worker "sh $HERE/stub-worker.sh" \
    --cgi-dir "$HERE" "$@" >> "$T/out.log" 2>&1 &
  SUP=$!
  wait_for halted || fail "supervisor did not stay down"
  wait_for conf_port >/dev/null || fail "no httpd.conf written"
  conf_port
  stop_sup
}
printf '{"port":9123}' > "$D/config.json"
[ "$(down_port)" = 9123 ] || fail "config port 9123 not used, got $(conf_port)"
if [ "$HAS_BUSYBOX" = 1 ]; then
  PORT=9123; queue 1
  TMPDIR=$T/tmp "$SH" "$HERE/entrypoint.sh" --config-dir "$D" --backoff-ms 10 --worker "sh $HERE/stub-worker.sh" --cgi-dir "$HERE" >> "$T/out.log" 2>&1 &
  SUP=$!
  expect_http /healthz 503 test
  stop_sup
fi
[ "$(down_port --port 9000)" = 9000 ] || fail "--port did not override config"
printf '{"port":"abc"}' > "$D/config.json"
[ "$(down_port)" = 8787 ] || fail "non-integer port: want 8787"
printf '{"port":70000}' > "$D/config.json"
[ "$(down_port)" = 8787 ] || fail "out-of-range port: want 8787"
rm -f "$D/config.json"
[ "$(down_port)" = 8787 ] || fail "missing config: want 8787"
echo "ok - $NAME"

echo "all supervisor tests passed (busybox httpd: $([ "$HAS_BUSYBOX" = 1 ] && echo yes || echo no))"
