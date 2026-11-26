# Headless bench

End-to-end checks of the headless against a real `budgero/budgero:v1.22.1` in Docker
(spec §12.1 and §12.2, milestones 1 and 2 "Done when").

```bash
HEADLESS_BENCH=1 pnpm --filter @budgero/headless exec vitest run test/bench.m1.test.ts
```

- `HEADLESS_BENCH_KILLS` (default 100) and `HEADLESS_BENCH_SEED` drive scenario 5; the seed is printed.
- `HEADLESS_BENCH_ECHO=1` echoes every supervisor/worker line.
- The bundle is rebuilt once per run (`test/bench.global-setup.ts`).
- Leaked containers (each file stops only its own server, so m1 and m2 can run together): `docker ps -q -f label=budgero-bench=1 | xargs -r docker stop`.

Last full run (26/11/2026, 100 kills): 33 tests green, **wall time 278 s** (scenario 5 ≈ 126 s,
scenario 17 ≈ 68 s). Scenario 4 covers the read-path crash points; the write points are m2 scenario 2.

## Milestone 2 (writes, spec §12.2)

```bash
HEADLESS_BENCH=1 pnpm --filter @budgero/headless exec vitest run test/bench.m2.test.ts
```

Last full run (26/11/2026): 28 tests green, scenario 23 todo, scenario 24 skipped, **wall time 178 s**; m1 + m2 in one vitest run (parallel files): 61 green, **271 s** (scenario 17 ≈ 41 s and
scenario 7 ≈ 33 s wait out the 30 s answer window; scenario 18 ≈ 32 s).

- Every writer runs through its own proxy; `serverLog()` reads `GET /sync/mutations` straight from the server
  (never through a proxy, so scenario 26 keeps the m1 allowlist).
- The bench's `write()` retries a 503 `not_ready`/`pending` for up to 5 s, as a client must: right after a
  200 the receive chain may still be finishing the ack, and the gate (§8.1 step 2) is closed for a moment.
- Scenario 23 (op 2 throwing in prepare) is a todo: no validated PATCH can reach a throwing `prepare`
  (only `updateColumn` on `accountid`, which the schema refuses). `test/engine.test.ts` covers it.
- Scenario 24 runs only with `HEADLESS_BENCH_JWT=1`: `SELF_HOST_JWT_TTL_HOURS` is whole hours (0 means 24),
  so the first refresh lands 55 min after login (about 65 min of wall time).
- FX: core fetches `/api/v1/exchange-rates` with a relative URL; the bench process installs the same base
  URL as the worker so the peer's own applies fetch the rates too.

## Things the server does that the bench has to know

- `BUDGERO_ADMIN_PASSWORD` is ignored by the image: the bench registers its own users.
- `budgets.create` needs `badgeIcon` and `numberFormat`.
- The worker's cwd must hold `node_modules/sql.js`.
- One `Peer` per process at a time (module-global runtime). Spaces that need no peer (throwaway spaces
  for injected mutations) come from `rawSpace()` in `test/bench.helpers.ts`.
- **Auth is rate-limited per client IP**: about 10 register/login calls, then one every ~10 s, keyed on
  `X-Forwarded-For`. The bench relaunches the headless hundreds of times from one IP, so the m1
  proxies run with `spreadClientIps` and the helpers send a random `X-Forwarded-For`. The headless
  itself treats a 429 as transient and retries (scenario 8b checks it with a canned 429).
- A history restore of a snapshot bound at 0 is republished unbound (`mode=replay`): a headless
  started on it halts `bootstrap_failed:unbound_blob`. Scenario 13 restores a snapshot bound at 1.
- Without busybox httpd the supervisor stays down without HTTP; scenario 24 checks `/healthz` 503 only
  when `busybox` is on the PATH and otherwise reads `supervisor-state` and `rebuilds.log`.
