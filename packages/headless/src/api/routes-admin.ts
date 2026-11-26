import { log } from '../logging.js';
import type { ApiCtx } from '../startup.js';
import { keyRef } from '../writes/canonical.js';
import { json, NOT_FOUND, type Result, type Route } from './result.js';

const conflict = json(409, { error: 'state' });
const hasEntry = (ctx: ApiCtx, key: string) => ctx.quarantine!.entries().some((e) => e.key === key);

/** §8.2: request-scoped drop of a nacked record's ops still in the outbox, then exit 75. */
async function drop(ctx: ApiCtx, id: string): Promise<Result> {
  const ledger = ctx.ledger!;
  const outbox = ctx.outbox!;
  if (!ledger.byOpId(id)) return NOT_FOUND;
  const release = await ctx.applyPhaseLock.acquire(); // an op mid-apply would rewrite the id into outbox.json
  try {
    const rec = ledger.byOpId(id); // re-read under the lock
    const inOutbox = outbox.currentIds();
    if (ctx.sm.state !== 'outbox_blocked' || !rec || !inOutbox.has(id) || !rec.ops.some((o) => o.state === 'nacked' && inOutbox.has(o.opId))) return conflict;
    outbox.rejectSaves(); // until exit
    await Promise.all([outbox.chain.settled(), ledger.chain.settled(), ctx.quarantine?.settled()]);
    const ids = rec.ops.filter((o) => outbox.currentIds().has(o.opId)).map((o) => o.opId);
    const dropped = new Set(ids);
    try {
      await ledger.upsert({ ...rec, ops: rec.ops.map((o) => (dropped.has(o.opId) ? { ...o, state: 'dropped' } : o)) }); // one write
      await outbox.dropIds(ids);
    } catch (err) {
      log('error', 'admin drop: durable write failed', { err, record: keyRef(rec.key) });
      await ctx.halt('durable_write_failed');
      return json(500, { error: 'durable_write_failed' });
    }
    log('info', 'admin drop', { record: keyRef(rec.key), dropped: ids.length });
    ctx.exit(75, 'admin_drop'); // now, not after the answer: a vanished client must not cancel it
    return json(200, { dropped: ids });
  } finally {
    release();
  }
}

export const adminRoutes: Route[] = [
  {
    method: 'POST', path: /^\/v1\/admin\/quarantine\/([^/]+)\/ack$/, kind: 'admin',
    handle: async (ctx, [key]) => {
      if (!hasEntry(ctx, key!)) return NOT_FOUND;
      await ctx.quarantine!.ack(key!);
      return json(200, { key, acked: true });
    },
  },
  {
    method: 'POST', path: /^\/v1\/admin\/quarantine\/([^/]+)\/retry$/, kind: 'admin', states: ['live'],
    handle: async (ctx, [key]) => {
      if (!hasEntry(ctx, key!)) return NOT_FOUND;
      await ctx.quarantine!.remove(key!);
      ctx.sm.set('draining', 'quarantine_retry');
      ctx.exit(77, 'quarantine_retry');
      return json(200, { key, removed: true });
    },
  },
  {
    method: 'POST', path: /^\/v1\/admin\/outbox\/([^/]+)\/drop$/, kind: 'admin', states: ['outbox_blocked'],
    handle: (ctx, [id]) => drop(ctx, id!),
  },
];
