# @budgero/headless

Headless Node client for Budgero (peer of the web app). Design: `docs/superpowers/specs/2026-11-24-budgero-headless-client-design.md` in lzc-budgero; REST API: [docs/api.md](docs/api.md).

## Supervisor

`scripts/entrypoint.sh` runs the worker (`node /app/dist/headless.mjs`) as a child, because Lazycat ignores `restart:` policies. After every exit it appends `{ts, code, reason, outbox_size}` to `rebuilds.log` (from the worker's `exit-info`) and decides:

- **75 / 76 / 77**: relaunch at once. **78**: relaunch after `--backoff-ms × 2^n` (5 s → 5 min cap); 20 consecutive 78 (no child with `uptime_s ≥ 600` in between) ⇒ down `bootstrap_retries_exhausted`.
- **143**: the supervisor exits 143 too. `TERM`/`INT` to the supervisor is forwarded to the child.
- **anything else** (1, 137, 0…): down, reason from `exit-info` or `worker_exit_<code>`.
- **Budgets** over the last 24 h of `rebuilds.log`: the 21st code 75 ⇒ `rebuild_storm` (a 75 right after a 75/76/77 with `outbox_size > 0` is not counted), the 51st code 77 ⇒ `restore_storm`.

While down it writes `supervisor-state` and serves `GET /healthz` (503) and `GET /v1/status` (200, no bearer), both `{"state":"halted","reason":…}`, through busybox httpd CGI on port 8787.

**Clearing a storm**: rename `rebuilds.log` (keep it as evidence) and restart the container; `supervisor-state` is discarded at start. Tests: `pnpm --filter @budgero/headless test:sh`.
