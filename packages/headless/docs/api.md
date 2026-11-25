# Headless REST API (v1, milestone 1)

`node:http` on `0.0.0.0:<config.port>` (default 8787). JSON in and out, `content-type: application/json`.
Spec: `lzc-budgero/docs/superpowers/specs/2026-11-24-budgero-headless-client-design.md` §7.3, §8.2, §8.4, §10.

## Auth

`Authorization: Bearer <token>` (scheme case-insensitive) from the `tokens` file, compared in constant time against every token.
Missing/unknown ⇒ `401 {"error":"unauthorized"}`; role too low ⇒ `403 {"error":"role"}`.
Roles: `read` (GET), `write` (+ writes), `admin` (+ `/v1/admin/*`). `GET /healthz` never needs a token;
`GET /v1/status` needs none in `not_configured`.

## States

Route × state codes are exactly the §7.3 table. Reads answer `503 {"error":"not_ready"}` outside `live`,
except in `bootstrapping` once the activation report was accepted (then `stale: true`). In M1 every write
(`POST/PATCH/PUT/DELETE` under `/v1/` except admin) answers `503 {"error":"not_ready"}` in every state. Unknown route ⇒ `404 {"error":"not_found"}`.

## Services

One `Services` object per DB (`src/platform/services.ts`, `ServiceManager.initialize` as in the web app),
shared by the op registry (`getRuntime().services()`) and these reads.

## Field names

Read routes return core's objects **verbatim** (core's own names: PascalCase rows such as `ID`, `Name`,
`BudgetID`, `OutflowConverted`; camelCase objects such as recurring templates and the RTA breakdown),
inside an envelope `{"data": ..., "stale": bool}`. Amounts are integer milliunits. Every read is scoped
to `config.budgetId`. Status and admin bodies are snake_case as in §10.

| Route | `data` |
|---|---|
| `GET /v1/accounts` | `accounts.listAccounts(budgetId)` |
| `GET /v1/category-groups` | `categories.getAllCategoryGroups(budgetId)` |
| `GET /v1/categories` | `categories.getAllCategories(budgetId)` |
| `GET /v1/payees` | `payees.getPayeesWithUsage(budgetId)` |
| `GET /v1/transactions` | `transactions.getAllTransactionsDetailed(budgetId)` rows, projected rows excluded, filtered |
| `GET /v1/transactions/{id}` | one such row; `404` if not in the budget |
| `GET /v1/months/{YYYY-MM}` | `{month, categories: getMonthlyBudget(month), readyToAssign: getReadyToAssignBreakdown(month)}` (process TZ); `400` on a bad month |
| `GET /v1/recurring` | `recurring.listRecurringTransactions(budgetId)` (active templates) |
| `GET /v1/ops` | `{allowed, destructive, closed, closedPrefixes, allowDestructive}` |

`/v1/transactions` query: `account`, `category` (ids), `payee` (exact), `since`/`until` (`YYYY-MM-DD`,
inclusive), `cleared` (`true|false`; reconciled counts as cleared), `limit` (default 100, clamped to 1000,
≥ 1), `offset` (≥ 0). A malformed value ⇒ `400 {"error":"schema","field":...}`.

## Status

`GET /healthz` ⇒ `{state, reason}`. `GET /v1/status` ⇒ `{state, reason, stale, cursor, outbox_size,
outbox_divergent, last_nack, rebuilds_24h, restores_24h, live_since, last_exit: {code, reason, at}|null,
rules_in_budget, restores_inproc_24h, quarantined: [{key, version, op, error, acked, covered, tainted}],
versions: {server, bundled}}`. `rebuilds_24h`/`restores_24h` count exits 75/77 in `rebuilds.log` (malformed
lines skipped), `restores_inproc_24h` the `restore_inproc` lines of `halts.log`, `rules_in_budget` the
enabled continuous rules. `last_nack`/`outbox_divergent` are always `null`/`false` in M1.

`GET /v1/mutations/{id}` ⇒ `{id, state, version, reordered}`, `intent|queued` shown as `pending`.

## Admin (role `admin`)

- `POST /v1/admin/quarantine/{key}/ack` ⇒ `{key, acked: true}`; `404` unknown key.
- `POST /v1/admin/quarantine/{key}/retry` (only in `live`, else `409 {"error":"state"}`) ⇒ entry removed,
  exit 77 scheduled at once.
- `POST /v1/admin/outbox/{id}/drop` (only in `outbox_blocked`, on a record with a `nacked` op whose id is in
  the outbox and a `nacked` op of it still in the outbox, else `409`) ⇒ `{dropped: [ids]}`: every op of the record still in the outbox marked
  `dropped`, removed from `outbox.json`, exit 75 scheduled at once. A failed ledger/outbox write ⇒ halt
  `durable_write_failed`, `500 {"error":"durable_write_failed"}`. `404` for an id not in the ledger.
