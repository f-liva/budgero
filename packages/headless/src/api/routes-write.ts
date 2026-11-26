import { randomUUID } from 'node:crypto';
import { SchemaError, validateArgs } from '../writes/schemas.js';
import { assertOwnership } from '../writes/ownership.js';
import { idempotencyKey, readJsonBody } from './body.js';
import { tierOf } from './op-policy.js';
import { json, NOT_READY, type Route } from './result.js';
import { readServices } from './routes-read.js';

const CREATE_OPS = ['transactions.add', 'categories.create', 'categoryGroups.create', 'accounts.create', 'recurring.create', 'transactions.addTransfer'];

export const writeRoutes: Route[] = [
  {
    method: 'POST', path: /^\/v1\/ops\/([^/]+)$/, kind: 'write',
    handle: async (ctx, [op], _q, req) => {
      try {
        const key = idempotencyKey(req!);
        const body = await readJsonBody(req!);
        const tier = tierOf(op!);
        if (tier === 'closed' || (tier === 'destructive' && !ctx.config!.allowDestructive)) return json(403, { error: 'policy' });
        const budgetId = ctx.config!.budgetId;
        const args = validateArgs(op!, body, { budgetId });
        const services = readServices(ctx);
        if (services) assertOwnership(op!, args, services, budgetId); // on the validated copy
        else if (ctx.sm.state === 'live') return NOT_READY;
        const generated: { transferId?: string } = {};
        if (op === 'transactions.addTransfer') {
          // a retry re-executes with the id the record already holds, never a fresh one
          generated.transferId = ctx.ledger!.byKey(key)?.generated.transferId ?? randomUUID();
          args.transferId = generated.transferId;
        }
        return await ctx.writes!.execute({
          key, method: 'POST', path: `/v1/ops/${op}`, body, ops: [{ op: op!, args, create: CREATE_OPS.includes(op!) }], generated,
        });
      } catch (e) {
        if (e instanceof SchemaError) return json(422, { error: 'schema', field: e.field });
        throw e;
      }
    },
  },
];
