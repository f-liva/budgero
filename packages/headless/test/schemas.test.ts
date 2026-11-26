import { describe, expect, it } from 'vitest';
import { OP_POLICY } from '../src/api/op-policy.js';
import { SCHEMAS, SchemaError, validateArgs } from '../src/writes/schemas.js';

const ctx = { budgetId: 7 };
const v = (op: string, args: unknown) => validateArgs(op, args, ctx);
/** The SchemaError's field, or a failure when it does not throw one. */
const field = (op: string, args: unknown): string => {
  try {
    v(op, args);
  } catch (e) {
    if (e instanceof SchemaError) return e.field;
    throw e;
  }
  throw new Error('no SchemaError');
};

const ADD = { accountId: 1, categoryId: 2, date: '2026-11-26', outflow: 12_500, memo: 'm', payee: 'Shop' };
const ALWAYS = ['mutationId', 'meta', 'idempotencyKey', 'opClock', 'exchangeRateOverride', 'fromPush', 'mirror', 'Mirror', 'importIdentities', 'currencyRates'];

describe('validateArgs', () => {
  it('accepts a plain add and forces budgetId', () => {
    const out = v('transactions.add', { ...ADD, budgetId: 99 });
    expect(out).toEqual({ ...ADD, budgetId: 7 });
  });

  it('returns a copy', () => {
    const args = { ...ADD, splits: [{ categoryId: 2, outflow: 12_500 }] };
    const out = v('transactions.add', args);
    expect(out).not.toBe(args);
    expect(out.splits).not.toBe(args.splits);
    expect(args).not.toHaveProperty('budgetId');
  });

  it.each([[undefined], [null], [[]], ['x'], [3]])('non-object args %j ⇒ schema', (args) => {
    expect(field('transactions.add', args)).toBe('args');
  });

  it('unknown key ⇒ schema naming it', () => {
    expect(field('transactions.add', { ...ADD, bogus: 1 })).toBe('bogus');
    expect(field('transactions.add', { ...ADD, splits: [{ categoryId: 2, outflow: 12_500, pair_id: 'x' }] })).toBe('splits.0.pair_id');
  });

  it.each(ALWAYS)('always-rejected %s at top level ⇒ schema', (key) => {
    expect(field('transactions.add', { ...ADD, [key]: 1 })).toBe(key);
  });

  it.each(ALWAYS)('always-rejected %s nested ⇒ schema', (key) => {
    expect(field('transactions.add', { ...ADD, splits: [{ categoryId: 2, outflow: 12_500, [key]: 1 }] })).toBe(`splits.0.${key}`);
    expect(field('rules.create', { input: { name: 'r', conditions: [{ field: 'memo', operator: 'equals', value: { [key]: 1 } }], actions: [] } }))
      .toBe(`input.conditions.0.value.${key}`);
  });

  it.each([
    ['transactions.add', { ...ADD, id: 5 }, 'id'],
    ['categories.create', { parentId: 1, name: 'c', id: 5 }, 'id'],
    ['categoryGroups.create', { name: 'g', id: 5 }, 'id'],
    ['accounts.create', { name: 'a', type: 'checking', currency: 'EUR', id: 5 }, 'id'],
    ['recurring.create', { input: { accountId: 1, name: 'r', amount: 1, direction: 'outflow', id: 5 } }, 'input.id'],
    ['transactions.addTransfer', { source: { accountId: 1, date: '2026-11-26', outflow: 1, id: 5 }, destination: { accountId: 2, date: '2026-11-26', inflow: 1 } }, 'source.id'],
    ['transactions.addTransfer', { source: { accountId: 1, date: '2026-11-26', outflow: 1 }, destination: { accountId: 2, date: '2026-11-26', inflow: 1, id: 5 } }, 'destination.id'],
  ])('create op %s rejects a caller id', (op, args, f) => {
    expect(field(op, args)).toBe(f);
  });

  it('transactions.add: empty transferId ok, non-empty ⇒ schema', () => {
    expect(v('transactions.add', { ...ADD, transferId: '' }).transferId).toBe('');
    expect(field('transactions.add', { ...ADD, transferId: 'tr-1' })).toBe('transferId');
  });

  it('addTransfer with transferId ⇒ schema', () => {
    const legs = { source: { accountId: 1, date: '2026-11-26', outflow: 1 }, destination: { accountId: 2, date: '2026-11-26', inflow: 1 } };
    expect(v('transactions.addTransfer', legs)).toEqual({ ...legs, budgetId: 7 });
    expect(field('transactions.addTransfer', { ...legs, transferId: 'x' })).toBe('transferId');
    expect(field('transactions.addTransfer', { ...legs, transferId: '' })).toBe('transferId');
  });

  it("updateColumn columnName 'cleared' ⇒ schema", () => {
    expect(field('transactions.updateColumn', { id: 1, columnName: 'cleared', newValue: true })).toBe('columnName');
    expect(field('transactions.updateColumn', { id: 1, columnName: 'Cleared', newValue: true })).toBe('columnName');
  });

  it("updateColumn 'CategoryID' normalised and accepted; integer newValue", () => {
    expect(v('transactions.updateColumn', { id: 1, columnName: 'CategoryID', newValue: 3 })).toEqual({ id: 1, columnName: 'CategoryID', newValue: 3 });
    expect(v('transactions.updateColumn', { id: 1, columnName: 'category_id', newValue: 3 }).columnName).toBe('CategoryID');
    expect(v('transactions.updateColumn', { id: 1, columnName: 'date', newValue: '2026-11-01' }).columnName).toBe('Date');
    expect(field('transactions.updateColumn', { id: 1, columnName: 'categoryid', newValue: '3' })).toBe('newValue');
    expect(field('transactions.updateColumn', { id: 1, columnName: 'OutflowConverted', newValue: 1.5 })).toBe('newValue');
    expect(field('transactions.updateColumn', { id: 1, columnName: 'Date', newValue: '2026-02-30' })).toBe('newValue');
    expect(field('transactions.updateColumn', { id: 1, columnName: 'Memo', newValue: 'x', budgetId: 7 })).toBe('budgetId');
  });

  it("accounts.update with type ⇒ schema; copy has type '' and currency ''", () => {
    expect(field('accounts.update', { id: 1, name: 'n', type: 'savings' })).toBe('type');
    for (const k of ['currency', 'metadata', 'onBudget', 'linked_category_id', 'cc_payment_category_id', 'debt_total', 'paid_so_far']) {
      expect(field('accounts.update', { id: 1, name: 'n', [k]: 1 })).toBe(k);
    }
    expect(v('accounts.update', { id: 1, name: 'n' })).toEqual({ id: 1, name: 'n', type: '', currency: '' });
  });

  it('setCleared with two ids ⇒ schema', () => {
    expect(v('transactions.setCleared', { ids: [1], cleared: true })).toEqual({ ids: [1], cleared: true });
    expect(field('transactions.setCleared', { ids: [1, 2], cleared: true })).toBe('ids');
    expect(field('transactions.setCleared', { ids: [], cleared: true })).toBe('ids');
    expect(field('transactions.setCleared', { cleared: true })).toBe('ids');
  });

  it('rules.create / rules.update continuous ⇒ schema', () => {
    const input = { name: 'r', conditions: [], actions: [], mode: 'continuous' };
    expect(field('rules.create', { input })).toBe('input.mode');
    expect(field('rules.update', { id: 1, patch: { mode: 'continuous' } })).toBe('patch.mode');
    expect(v('rules.create', { input: { ...input, mode: 'one_time' } }).input).toMatchObject({ budgetId: 7, mode: 'one_time' });
    // core createRule defaults a missing mode to 'continuous' (core rules/index.ts:465): mode is required.
    expect(field('rules.create', { input: { name: 'r', conditions: [], actions: [] } })).toBe('input.mode');
  });

  it('rules.execute 501 ids ⇒ schema; empty ⇒ schema', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect(v('rules.execute', { ruleId: 1, options: { transactionIds: ids(500) } }).options).toEqual({ transactionIds: ids(500) });
    expect(field('rules.execute', { ruleId: 1, options: { transactionIds: ids(501) } })).toBe('options.transactionIds');
    expect(field('rules.execute', { ruleId: 1, options: { transactionIds: [] } })).toBe('options.transactionIds');
    expect(field('rules.execute', { ruleId: 1, options: {} })).toBe('options.transactionIds');
    expect(field('rules.execute', { ruleId: 1 })).toBe('options');
    expect(field('rules.execute', { ruleId: 1, options: { transactionIds: [1], trigger: 'continuous' } })).toBe('options.trigger');
  });

  it.each([12.5, '12500', -1, 2 ** 53, NaN, null])('outflow %j ⇒ schema naming outflow', (outflow) => {
    expect(field('transactions.add', { ...ADD, outflow })).toBe('outflow');
  });

  it.each([
    ['transactions.add', { ...ADD, splits: [{ categoryId: 2, inflow: -5 }] }, 'splits.0.inflow'],
    ['transactions.add', { ...ADD, splits: [{ categoryId: 2, outflow: 1, receivedAmount: 0.5 }] }, 'splits.0.receivedAmount'],
    ['transactions.saveSplits', { transactionId: 1, amount: { outflow: 1.5 } }, 'amount.outflow'],
    ['transactions.saveSplits', { transactionId: 1, splits: [{ category_id: 2, outflow: '1' }] }, 'splits.0.outflow'],
    ['transactions.addTransfer', { source: { accountId: 1, date: '2026-11-26', outflow: -1 }, destination: { accountId: 2, date: '2026-11-26' } }, 'source.outflow'],
    ['transactions.updateColumn', { id: 1, columnName: 'inflowconverted', newValue: -1 }, 'newValue'],
  ])('%s amount guard ⇒ %s', (op, args, f) => {
    expect(field(op, args)).toBe(f);
  });

  it.each(['2026-1-01', '26-11-01', '2026-11-26T10:00:00', '2026-13-01', 20261126])('date %j ⇒ schema', (date) => {
    expect(field('transactions.add', { ...ADD, date })).toBe('date');
  });

  it('saveSplits rejects PascalCase / pair / original / order keys and exactAmount', () => {
    for (const k of ['CategoryID', 'PairID', 'pair_id', 'inflow_original', 'outflow_original', 'order_index', 'received_amount']) {
      expect(field('transactions.saveSplits', { transactionId: 1, splits: [{ category_id: 2, outflow: 1, [k]: 1 }] })).toBe(`splits.0.${k}`);
    }
    expect(field('transactions.saveSplits', { transactionId: 1, exactAmount: {} })).toBe('exactAmount');
  });

  it('budgetId forced on nested paths', () => {
    const r = v('recurring.create', {
      input: { budgetId: 99, accountId: 1, name: 'r', amount: 100, direction: 'outflow', schedule: { startDate: '2026-12-01', intervalUnit: 'month' } },
    });
    expect((r.input as { budgetId: number }).budgetId).toBe(7);
    const b = v('monthlyBudgets.batchUpsertAssignments', {
      assignments: [{ categoryId: 1, amount: 10, month: '2026-11', budgetId: 99 }, { categoryId: 2, amount: 20, month: '2026-11' }],
    });
    expect((b.assignments as Array<{ budgetId: number }>).map((a) => a.budgetId)).toEqual([7, 7]);
    // splits carry no budgetId (spec §9 key set): sending one is an unknown key.
    expect(field('transactions.add', { ...ADD, splits: [{ categoryId: 2, outflow: 12_500, budgetId: 99 }] })).toBe('splits.0.budgetId');
  });

  it('payees.rename rejects newPayeeId; budgetId forced', () => {
    expect(v('payees.rename', { oldName: 'a', newName: 'b' })).toEqual({ oldName: 'a', newName: 'b', budgetId: 7 });
    expect(field('payees.rename', { oldName: 'a', newName: 'b', newPayeeId: 3 })).toBe('newPayeeId');
  });

  it('unknown op ⇒ schema', () => {
    expect(field('transactions.import', {})).toBe('op');
  });

  it('coverage guard: every allowed/destructive op has a schema entry', () => {
    const missing = [...OP_POLICY.allowed, ...OP_POLICY.destructive].filter((op) => !(op in SCHEMAS));
    expect(missing).toEqual([]);
    const extra = Object.keys(SCHEMAS).filter((op) => !OP_POLICY.allowed.includes(op) && !OP_POLICY.destructive.includes(op));
    expect(extra).toEqual([]);
  });
});
