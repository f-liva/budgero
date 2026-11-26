# @budgero/headless

Headless Node client for Budgero (peer of the web app). Design: `docs/superpowers/specs/2026-11-24-budgero-headless-client-design.md` in lzc-budgero; REST API: [docs/api.md](docs/api.md).

## Status (milestone 2, 26/11/2026)

Reads (M1) and writes (M2) are done; the fork tag `headless-v1.22.1-2` and the image `fliva/budgero-headless:1.22.1-2` are local only until the push is approved.

Write routes (role `write`, `Idempotency-Key` required, amounts in milliunits; full table and answer codes in [docs/api.md](docs/api.md#writes-milestone-2)):

- `POST /v1/ops/{op}` (any op allowed by its tier, see `GET /v1/ops`)
- `POST /v1/transactions`, `PATCH /v1/transactions/{id}`, `DELETE /v1/transactions/{id}`
- `POST /v1/transfers`
- `PUT /v1/months/{YYYY-MM}/categories/{id}/assigned`, `POST /v1/months/{YYYY-MM}/move`

**Enabling writes**: set `"readOnly": false` in `config.json` and give a token the `write` (or `admin`) role. With `readOnly: true` the send window refuses every mutation frame, and a start that finds a non-empty outbox exits 1 `outbox_in_readonly`. Ops of the `destructive` tier (e.g. `transactions.deleteBatch`, `accounts.delete`) also need `"allowDestructive": true`, else `403 policy`.

The end-to-end benches against a real `budgero/budgero:v1.22.1` (M1 and M2 scenarios, how to run them, last timings) are in [bench/README.md](bench/README.md).

## Supervisor

`scripts/entrypoint.sh` runs the worker (`node /app/dist/headless.mjs`) as a child, because Lazycat ignores `restart:` policies. After every exit it appends `{ts, code, reason, outbox_size}` to `rebuilds.log` (from the worker's `exit-info`) and decides:

- **75 / 76 / 77**: relaunch at once. **78**: relaunch after `--backoff-ms × 2^n` (5 s → 5 min cap); 20 consecutive 78 (no child with `uptime_s ≥ 600` in between) ⇒ down `bootstrap_retries_exhausted`.
- **143**: the supervisor exits 143 too. `TERM`/`INT` to the supervisor is forwarded to the child.
- **anything else** (1, 137, 0…): down, reason from `exit-info` or `worker_exit_<code>`.
- **Budgets** over the last 24 h of `rebuilds.log`: the 21st code 75 ⇒ `rebuild_storm` (a 75 right after a 75/76/77 with `outbox_size > 0` is not counted), the 51st code 77 ⇒ `restore_storm`.

While down it writes `supervisor-state` and serves `GET /healthz` (503) and `GET /v1/status` (200, no bearer), both `{"state":"halted","reason":…}`, through busybox httpd CGI on port 8787.

**Clearing a storm**: rename `rebuilds.log` (keep it as evidence) and restart the container; `supervisor-state` is discarded at start. Tests: `pnpm --filter @budgero/headless test:sh`.
