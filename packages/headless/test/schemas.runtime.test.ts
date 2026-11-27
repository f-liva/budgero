// Required fields pinned to the real runtime: each row's op runs through the app's registry on a harness
// Device (real core, real sql.js). With the field the op succeeds; without it the op throws — which in the
// headless happens in apply, a 76 rebuild — so the schema must refuse it first with a 422.
// Origin: NAS 27/11/2026 11:43:53Z, transactions.add without date ⇒ ValidationError in apply ⇒ exit 76.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Device, installFxStub, resetClock, setToday } from '@shared/mutations/fuzz/harness';
import { installLocalStorageShim } from '../src/platform/storage.js';
import { createHeadlessDatabase, resetLoaderError } from '../src/platform/database.js';
import { setHeadlessRuntime } from '../src/platform/global.js';
import { servicesFor } from '../src/platform/services.js';
import { SchemaError, validateArgs } from '../src/writes/schemas.js';

const MONTH = '2026-10'; // setToday(0): 2026-10-16 noon
const D = '2026-10-16';
type Args = Record<string, unknown>;
type Refs = { budget: number; acctA: number; acctB: number; cat1: number };
let bytes: Uint8Array;
let r: Refs;

/** A copy of `o` without the key at dotted `path`. */
function drop(o: Args, path: string): Args {
  const copy = structuredClone(o);
  const keys = path.split('.');
  let cur: any = copy;
  for (const k of keys.slice(0, -1)) cur = cur[k];
  delete cur[keys.at(-1)!];
  return copy;
}

// `appOnly`: keys the app's payload carries that the headless generates itself (addTransfer's transferId).
const CASES: Array<{ op: string; args: (r: Refs) => Args; field: string; appOnly?: string[] }> = [
  { op: 'transactions.add', args: (r) => ({ budgetId: r.budget, accountId: r.acctA, categoryId: r.cat1, date: D, outflow: 1_000 }), field: 'date' },
  { op: 'transactions.add', args: (r) => ({ budgetId: r.budget, accountId: r.acctA, categoryId: r.cat1, date: D, outflow: 1_000 }), field: 'accountId' },
  {
    op: 'transactions.addTransfer',
    args: (r) => ({ budgetId: r.budget, source: { accountId: r.acctA, date: D, outflow: 500 }, destination: { accountId: r.acctB, date: D, inflow: 500 } }),
    field: 'source.accountId', appOnly: ['transferId'],
  },
  {
    op: 'transactions.addTransfer',
    args: (r) => ({ budgetId: r.budget, source: { accountId: r.acctA, date: D, outflow: 500 }, destination: { accountId: r.acctB, date: D, inflow: 500 } }),
    field: 'destination.date', appOnly: ['transferId'],
  },
  {
    op: 'monthlyBudgets.batchUpsertAssignments',
    args: (r) => ({ assignments: [{ categoryId: r.cat1, amount: 2_000, month: MONTH, budgetId: r.budget }] }),
    field: 'assignments.0.amount',
  },
  ...(['input.schedule', 'input.schedule.startDate'] as const).map((field) => ({
    op: 'recurring.create',
    args: (r: Refs) => ({
      input: {
        budgetId: r.budget, accountId: r.acctA, categoryId: r.cat1, name: 'Rent', amount: 80_000, direction: 'outflow',
        schedule: { startDate: '2026-10-20', intervalUnit: 'month', intervalCount: 1 },
      },
    }),
    field,
  })),
];

describe('schema-required fields the runtime requires (real registry + core)', () => {
  beforeAll(async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
    for (const m of ['log', 'warn', 'info', 'debug', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
    installLocalStorageShim();
    resetLoaderError();
    installFxStub();
    setToday(0);
    const db = await createHeadlessDatabase();
    const s = servicesFor(db);
    const budget = await s.budgets.createBudget({ name: 'B', space_id: 'space-fuzz', display_currency: 'EUR', badge_icon: 'x', number_format: 'en-US', create_default_categories: true } as never);
    const acctA = (await s.accounts.createAccount('Checking', budget, 'checking', 'EUR', 1_000_000 as never)).ID;
    const acctB = (await s.accounts.createAccount('Savings', budget, 'savings', 'EUR', 0 as never)).ID;
    const cat1 = s.monthlyBudgets.getMonthlyBudget(MONTH, budget).map((x) => x.CategoryID).sort((a, b) => a - b)[0]!;
    bytes = await (db as unknown as { backup(): Promise<Uint8Array> }).backup();
    r = { budget, acctA, acctB, cat1 };
  }, 60_000);

  afterAll(() => {
    resetClock();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function onDevice(op: string, args: Args): Promise<unknown> {
    const d = await Device.open('probe', bytes);
    setHeadlessRuntime(d.runtime as never);
    try {
      return await d.local(op, args);
    } finally {
      d.close();
    }
  }

  it.each(CASES)('$op without $field: runtime throws, schema refuses', async ({ op, args, field, appOnly = [] }) => {
    const app = { ...args(r), ...Object.fromEntries(appOnly.map((k) => [k, 'tr-probe'])) };
    await expect(onDevice(op, app)).resolves.not.toThrow(); // control: the payload is valid with the field
    await expect(onDevice(op, drop(app, field))).rejects.toThrow();
    const full = args(r);
    const without = drop(full, field);
    let refused: unknown;
    try {
      validateArgs(op, without, { budgetId: r.budget });
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(SchemaError);
    expect((refused as SchemaError).field).toBe(field);
  });
});
