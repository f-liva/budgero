# Headless REST API (v1, milestones 1-2)

`node:http` on `0.0.0.0:<config.port>` (default 8787). JSON in and out, `content-type: application/json`.
Spec: `lzc-budgero/docs/superpowers/specs/2026-11-24-budgero-headless-client-design.md` §7.3, §8.2, §8.4, §10.

## Auth

`Authorization: Bearer <token>` (scheme case-insensitive) from the `tokens` file, compared in constant time against every token.
Missing/unknown ⇒ `401 {"error":"unauthorized"}`; role too low ⇒ `403 {"error":"role"}`.
Roles: `read` (GET), `write` (+ writes), `admin` (+ `/v1/admin/*`). `GET /healthz` never needs a token;
`GET /v1/status` needs none in `not_configured`.

## States

Route × state codes are exactly the §7.3 table. Reads answer `503 {"error":"not_ready"}` outside `live`,
except in `bootstrapping` once the activation report was accepted (then `stale: true`). Writes: see
[Writes](#writes-milestone-2); a write method on a `/v1/` path with no route answers `503 {"error":"not_ready"}`.
Unknown route ⇒ `404 {"error":"not_found"}`.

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
enabled continuous rules. `last_nack`/`outbox_divergent` come from the nack handling (§8.2).

`GET /v1/mutations/{id}` ⇒ `{id, state, version, reordered}`, `intent|queued` shown as `pending`.

## Admin (role `admin`)

- `POST /v1/admin/quarantine/{key}/ack` ⇒ `{key, acked: true}`; `404` unknown key.
- `POST /v1/admin/quarantine/{key}/retry` (only in `live`, else `409 {"error":"state"}`) ⇒ entry removed,
  exit 77 scheduled at once.
- `POST /v1/admin/outbox/{id}/drop` (only in `outbox_blocked`, on a record with a `nacked` op whose id is in
  the outbox and a `nacked` op of it still in the outbox, else `409`) ⇒ `{dropped: [ids]}`: every op of the record still in the outbox marked
  `dropped`, removed from `outbox.json`, exit 75 scheduled at once. A failed ledger/outbox write ⇒ halt
  `durable_write_failed`, `500 {"error":"durable_write_failed"}`. `404` for an id not in the ledger.

## Writes (milestone 2)

Role `write`. Every write needs `Idempotency-Key: [A-Za-z0-9_-]{16,128}` and (except `DELETE`) a JSON object
body of at most 64 KiB. Amounts are integer milliunits. Ids are checked against `config.budgetId`;
`budgetId` is forced wherever an op carries one.

| Route | Ops issued |
|---|---|
| `POST /v1/ops/{op}` | the op, body = its args (§9 schema; tier from `GET /v1/ops`) |
| `POST /v1/transactions` | 1 × `transactions.add`, body = its args |
| `PATCH /v1/transactions/{id}` | one `transactions.updateColumn` per field, in this order: `memo`, `payee`, `date`, `categoryId`, `accountId`, `outflow`, `inflow`; then `cleared` ⇒ `transactions.setCleared`. At least one field. `accountId` moves the row (core converts across currencies); a missing/foreign account, a transfer leg, or a split parent moved onto one of its lines' transfer accounts ⇒ `422 field accountId`. Amounts in a mixed PATCH are set in the destination account's context; a cross-currency move without a rate converts 1:1 and marks the row pending; reconciled rows move as-is |
| `DELETE /v1/transactions/{id}` | 1 × `transactions.delete` (no body) |
| `POST /v1/transfers` | 1 × `transactions.addTransfer` (`{source, destination, time?}`); `transferId` generated and kept for retries |
| `PUT /v1/months/{YYYY-MM}/categories/{id}/assigned` | 1 × `monthlyBudgets.upsertAssignment`; body `{amount, allowOverAssign?, allowOverspend?}`, `amount` = the new assigned total |
| `POST /v1/months/{YYYY-MM}/move` | 1 × `monthlyBudgets.batchUpsertAssignments` (not subject to `allowDestructive`); body `{from: id\|"rta", to: id\|"rta", amount, allowOverAssign?, allowOverspend?}` |

Checks (the web app's, run on the live DB only when the request will execute; a retry the ledger answers
skips them):
- assigned: an increase above Ready to Assign ⇒ `422 field allowOverAssign` unless `allowOverAssign: true`;
  a decrease that `checkFutureOverspending` flags ⇒ `422 field allowOverspend` unless `allowOverspend: true`.
  The generic `POST /v1/ops/monthlyBudgets.upsertAssignment` applies the same checks with no override.
- move: `amount > 0` (else `field amount`), `from ≠ to` (else `field to`). From a category: its available must
  be > 0 (else `field amount`), the amount is clamped to it (as the app's move does, useCategoryOperations.ts: the answer does not
  report the clamped amount, a retry answers from the record, so read the month back to see what moved), the
  future-overspend check runs on the source
  (`allowOverspend`), and the op carries two absolute totals (source assigned − moved, target assigned + moved),
  one when `to` is `rta`. From `rta`: one entry (target + amount), over-assign checked (`allowOverAssign`).
  An id with no row in the month ⇒ `field from|to`.

Answer body (`WriteAnswer`, `src/writes/ledger-rules.ts`):
`{mutationIds: [opId], ops: [{id, state, version, result?, requery?, entry?}], results: [result of each acked op],
status?, reordered?, partial?, error?}`, e.g. `200 {"results":[{"id":8631}],"mutationIds":["hdl_…"],"ops":[…]}`.

| Code | Body | When |
|---|---|---|
| 200 | answer, optional `reordered`/`partial`, `requery: true` on a create op of a reordered record | every op the server acked (or settled with some failed/skipped: `partial`) |
| 202 | answer + `status: pending\|blocked\|unknown` | not yet acked within 30 s, nacked, or outbox write unknown |
| 403 | `{"error":"policy"}` / `{"error":"role"}` | op not allowed by tier / token role |
| 409 | answer + `error: dropped` | an op was dropped by the admin |
| 422 | `{"error":"schema","field"}` | bad key, body, args, foreign id, failed check; nothing recorded |
| 422 | `{"error":"key_reuse"}` | same key, different method/path/body |
| 422 | answer + `error: failed` | the first op failed in prepare/apply |
| 429 | `{"error":"rebuild_window"}` | more than 5 exits 76 in 10 min |
| 503 | `{"error":"pending\|quarantine_pending\|not_ready"}` | write gate closed (§7.3, §8.1) |

A retry with the same key and body answers from the ledger in any state the route is reachable.
