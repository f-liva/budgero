# Headless bench

End-to-end checks of the headless against a real `budgero/budgero:v1.22.1` in Docker
(spec §12.1, milestone 1 "Done when").

```bash
HEADLESS_BENCH=1 pnpm --filter @budgero/headless exec vitest run test/bench.m1.test.ts
```

- `HEADLESS_BENCH_KILLS` (default 100) and `HEADLESS_BENCH_SEED` drive scenario 5; the seed is printed.
- `HEADLESS_BENCH_ECHO=1` echoes every supervisor/worker line.
- The bundle is rebuilt once per run (`test/bench.global-setup.ts`).
- Leaked containers: `docker ps -q -f label=budgero-bench=1 | xargs -r docker stop`.

Last full run (26/11/2026, 100 kills): 30 tests green, **wall time 280 s** (scenario 5 ≈ 128 s,
scenario 17 ≈ 68 s).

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
