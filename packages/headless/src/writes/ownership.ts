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

export function assertOwnership(op: string, args: Record<string, unknown>, services: Services, budgetId: number): void {
  walkShape(shapeOf(op, args), args, '', budgetId, (path, kind, id) => {
    if (budgetOf(services, kind, id, budgetId) !== budgetId) throw new SchemaError(path, `${path} is not in budget ${budgetId}`);
  });
  if (op === 'transactions.deleteByRef') {
    // The row a push reference resolves to (domains/transactions.ts:1247); a miss is a no-op delete.
    const tx = services.importHistory.duplicates.findOperation(`push:${String(args.messageId)}`);
    if (tx !== undefined && budgetOf(services, 'tx', tx, budgetId) !== budgetId) throw new SchemaError('messageId');
  }
}
