import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../logging.js';
import { countHalts } from '../platform/halts.js';
import type { OpState } from '../platform/ledger.js';
import type { HeadlessState } from '../state.js';
import type { ApiCtx } from '../startup.js';
import { readServices } from './routes-read.js';
import { json, NOT_FOUND, NOT_READY, type Route } from './result.js';

const DAY_MS = 86_400_000;
const HEALTHY: ReadonlySet<HeadlessState> = new Set(['not_configured', 'bootstrapping', 'draining', 'live']);

const liveSince = new WeakMap<ApiCtx, string>();

/** live_since: when the worker last entered `live` (cleared on leaving it). */
export function trackLiveSince(ctx: ApiCtx): void {
  if (ctx.sm.state === 'live') liveSince.set(ctx, new Date().toISOString());
  ctx.sm.onStateChange((state) => {
    if (state === 'live') liveSince.set(ctx, new Date().toISOString());
    else liveSince.delete(ctx);
  });
}

/** rebuilds.log (supervisor-written): 75/77 within 24 h, 76 within 10 min (§7.6 write 429); malformed lines skipped. */
export async function countRebuilds(dir: string, now = Date.now()): Promise<{ rebuilds: number; restores: number; applyThrows10m: number }> {
  const out = { rebuilds: 0, restores: 0, applyThrows10m: 0 };
  let text: string;
  try {
    text = await readFile(join(dir, 'rebuilds.log'), 'utf8');
  } catch {
    return out;
  }
  let warned = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e: { ts?: unknown; code?: unknown } | null = null;
    try {
      e = JSON.parse(line);
    } catch { /* counted below */ }
    if (!e || typeof e !== 'object' || typeof e.ts !== 'string') {
      if (!warned) log('warn', 'rebuilds.log: skipping malformed line');
      warned = true;
      continue;
    }
    if (!(Date.parse(e.ts) >= now - DAY_MS)) continue;
    if (e.code === 75) out.rebuilds++;
    else if (e.code === 77) out.restores++;
    else if (e.code === 76 && Date.parse(e.ts) >= now - 600_000) out.applyThrows10m++;
  }
  return out;
}

function rulesInBudget(ctx: ApiCtx): number {
  const s = readServices(ctx);
  if (!s || !ctx.config) return 0;
  try {
    return s.rules.listRules(ctx.config.budgetId).filter((r) => r.enabled && r.mode === 'continuous').length;
  } catch (err) {
    log('warn', 'status: rule count failed', { err });
    return 0;
  }
}

/** §10 field set, exactly. */
export async function statusBody(ctx: ApiCtx) {
  const { sm, info, dir } = ctx;
  const { rebuilds, restores } = await countRebuilds(dir);
  const last = info.lastExit;
  return {
    state: sm.state,
    reason: sm.reason ?? null,
    stale: sm.state !== 'live',
    cursor: ctx.coordinator()?.getSyncDiagnostics()?.cursor ?? null,
    outbox_size: ctx.outbox?.currentIds().size ?? 0,
    outbox_divergent: ctx.nacks?.divergent ?? false,
    last_nack: ctx.nacks?.last ?? null,
    rebuilds_24h: rebuilds,
    restores_24h: restores,
    live_since: liveSince.get(ctx) ?? null,
    last_exit: last ? { code: last.code, reason: last.reason, at: last.ts } : null,
    rules_in_budget: rulesInBudget(ctx),
    restores_inproc_24h: await countHalts(dir, 'restore_inproc', DAY_MS),
    quarantined: (ctx.quarantine?.entries() ?? []).map(({ key, version, op, error, acked, covered, tainted }) => ({
      key, version: version ?? null, op: op ?? null, error, acked, covered, tainted,
    })),
    versions: { server: info.serverVersion ?? null, bundled: info.bundledVersion },
  };
}

const PUBLIC_STATE: Partial<Record<OpState, string>> = { intent: 'pending', queued: 'pending' };

export const statusRoutes: Route[] = [
  {
    method: 'GET', path: /^\/healthz$/, kind: 'healthz',
    handle: ({ sm }) => json(HEALTHY.has(sm.state) ? 200 : 503, { state: sm.state, reason: sm.reason ?? null }),
  },
  { method: 'GET', path: /^\/v1\/status$/, kind: 'status', handle: async (ctx) => json(200, await statusBody(ctx)) },
  {
    method: 'GET', path: /^\/v1\/mutations\/([^/]+)$/, kind: 'mutation',
    handle: (ctx, [id]) => {
      const rec = ctx.ledger?.byOpId(id!);
      const op = rec?.ops.find((o) => o.opId === id);
      if (!rec || !op) return NOT_FOUND;
      return json(200, { id, state: PUBLIC_STATE[op.state] ?? op.state, version: op.version ?? null, reordered: rec.reordered });
    },
  },
  {
    // bench only (§12): the live DB bytes, for dumpDb comparisons against the peer
    method: 'GET', path: /^\/v1\/debug\/db$/, kind: 'admin',
    handle: async (ctx) => {
      if (ctx.bench !== true) return NOT_FOUND;
      const db = ctx.coordinator()?.getDatabase?.() as { backup(): Uint8Array | Promise<Uint8Array> } | undefined;
      return db ? json(200, await db.backup()) : NOT_READY;
    },
  },
];
