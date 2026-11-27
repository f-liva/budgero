// Budget ownership (spec §9): every id an op references must belong to the configured budget, looked up
// through core services on the live DB. Run on the copy validateArgs returned.
import type { Services } from '@budgero/core/browser';
import { SchemaError, shapeOf, walkShape, type RefKind } from './schemas.js';

/** The budget the row belongs to, or undefined when it does not exist. */
function budgetOf(s: Services, kind: RefKind, id: number, budgetId: number): number | undefined {
  try {
    switch (kind) {
      case 'tx': return s.transactions.getTransactionByID(id).BudgetID;
      case 'account': return s.accounts.getAccount(id).BudgetID;
      case 'category': return s.categories.getCategory(id).BudgetID;
      case 'group': return s.categories.getCategoryGroup(id).BudgetID;
      case 'label': return s.labels.getLabelById(id, budgetId).BudgetID; // looked up within budgetId
      case 'recurring': return s.recurring.getRecurringTransaction(id, { includeInactive: true }).budgetId;
      case 'rule': return s.rules.getRule(id).budgetId;
      case 'budget': return id;
    }
  } catch {
    return undefined; // not found
  }
}

type Line = { transferAccountId?: number | null; inflow?: number; outflow?: number };
interface Template { accountId: number; toAccountId: number | null; amount: number; direction: string }

/** Core's template-level split checks (recurring/index.ts:389-410 checkKeptSplits, :464-471): a transfer has no
 * lines, no line transfers to the template's account, the lines sum to the signed amount. Core throws in apply. */
function splitsFit(t: Template, lines: Line[] | null | undefined): boolean {
  if (!lines?.length) return true;
  if (t.toAccountId != null) return false;
  if (lines.some((l) => l.transferAccountId != null && l.transferAccountId === t.accountId)) return false;
  const net = lines.reduce((n, l) => n + (l.inflow ?? 0) - (l.outflow ?? 0), 0);
  return net === (t.direction === 'inflow' ? t.amount : -t.amount);
}

/** recurring.create / recurring.update against the template they leave (core recurring/index.ts:584, 692-722). */
function assertRecurringTemplate(op: string, args: Record<string, unknown>, s: Services): void {
  if (op === 'recurring.create') {
    const i = args.input as Record<string, unknown>;
    const t: Template = { accountId: i.accountId as number, toAccountId: (i.toAccountId as number | null) ?? null, amount: i.amount as number, direction: i.direction as string };
    if (t.toAccountId != null && t.toAccountId === t.accountId) throw new SchemaError('input.toAccountId');
    if (!splitsFit(t, i.splits as Line[] | null | undefined)) throw new SchemaError('input.splits');
    return;
  }
  if (op !== 'recurring.update') return;
  const p = args.patch as Record<string, unknown>;
  const existing = s.recurring.getRecurringTransaction(args.id as number, { includeInactive: true });
  const t: Template = {
    accountId: p.accountId !== undefined ? (p.accountId as number) : existing.accountId,
    toAccountId: p.toAccountId !== undefined ? ((p.toAccountId as number | null) ?? null) : existing.toAccountId,
    amount: p.amount !== undefined ? (p.amount as number) : existing.amount,
    direction: (p.direction as string | undefined) ?? existing.direction,
  };
  if (t.toAccountId != null && t.toAccountId === t.accountId) throw new SchemaError(p.toAccountId !== undefined ? 'patch.toAccountId' : 'patch.accountId');
  // core keeps the existing lines when the patch omits them or sends them back unchanged (an undo)
  const keeps = p.splits === undefined || (existing.splits != null && JSON.stringify(p.splits) === JSON.stringify(existing.splits));
  if (!keeps) {
    if (!splitsFit(t, p.splits as Line[] | null)) throw new SchemaError('patch.splits');
  } else if (!splitsFit(t, existing.splits)) {
    const culprit = ['toAccountId', 'accountId', 'amount', 'direction'].find((k) => p[k] !== undefined);
    throw new SchemaError(culprit ? `patch.${culprit}` : 'patch');
  }
}

export function assertOwnership(op: string, args: Record<string, unknown>, services: Services, budgetId: number): void {
  walkShape(shapeOf(op, args), args, '', budgetId, (path, kind, id) => {
    if (budgetOf(services, kind, id, budgetId) !== budgetId) throw new SchemaError(path, `${path} is not in budget ${budgetId}`);
  });
  assertRecurringTemplate(op, args, services);
  if (op === 'transactions.deleteByRef') {
    // The row a push reference resolves to (domains/transactions.ts:1247); a miss is a no-op delete.
    const tx = services.importHistory.duplicates.findOperation(`push:${String(args.messageId)}`);
    if (tx !== undefined && budgetOf(services, 'tx', tx, budgetId) !== budgetId) throw new SchemaError('messageId');
  }
}
