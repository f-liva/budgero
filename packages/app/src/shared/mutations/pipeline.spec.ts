import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The device needs the Node database adapter; production uses the browser entry.
// eslint-disable-next-line no-restricted-imports
import { asMilli } from '@budgero/core';
import type { MutationSpec } from '@budgero/runtime';
import { Device } from './fuzz/harness';
import { runMutationPipeline } from './pipeline';

vi.mock('@shared/runtime/global', async (importOriginal) => {
  const { runtimeHolder } = await import('./fuzz/runtime-holder');
  return {
    ...(await importOriginal<object>()),
    getRuntime: () => runtimeHolder.current?.runtime ?? null,
  };
});

/** A budget with one continuous rule (memo "coffee" -> payee "Coffee Shop"), seeded outside the pipeline. */
async function seed(device: Device) {
  const { services } = device;
  const budgetId = await services.budgets.createBudget({
    name: 'Pipeline',
    display_currency: 'USD',
    badge_icon: 'dollar',
    number_format: '123,456.78',
    create_default_categories: true,
  });
  const account = await services.accounts.createAccount(
    'Checking',
    budgetId,
    'Checking',
    'USD',
    asMilli(0),
    {},
    true
  );
  const categoryId = (services.categories.getAllCategories(budgetId) as { ID: number }[])[0]!.ID;
  services.rules.createRule({
    budgetId,
    name: 'coffee',
    mode: 'continuous',
    conditions: [{ field: 'memo', operator: 'contains', value: 'coffee' }],
    actions: [{ type: 'payee.set', payload: { payee: 'Coffee Shop' } }],
  });
  return { budgetId, accountId: account.ID, categoryId };
}

describe('runMutationPipeline', () => {
  let device: Device;
  let add: MutationSpec;

  beforeEach(async () => {
    device = await Device.open('pipeline');
    const { budgetId, accountId, categoryId } = await seed(device);
    add = {
      op: 'transactions.add',
      payload: {
        budgetId,
        accountId,
        categoryId,
        date: '2026-09-01',
        outflow: 1000,
        payee: 'Cafe',
        memo: 'coffee',
      },
    };
  });

  afterEach(() => device.close());

  const coordinator = () =>
    (device.runtime as unknown as { coordinator: { executeMutation: never } }).coordinator;
  const payeeOf = (id: number) =>
    (
      device.adapter.prepare('SELECT Payee FROM transactions WHERE ID = ?').get(id) as {
        Payee: string;
      }
    ).Payee;

  it('with runContinuousRules:false transactions.add issues exactly one mutation (no rules.execute)', async () => {
    const runRules = vi.fn(async () => {});
    const { result } = await device.run(() =>
      runMutationPipeline<number>(add, {
        coordinator: coordinator(),
        services: () => device.services,
        runContinuousRules: false,
        runRules,
      })
    );

    expect(device.outbox.map((m) => m.op)).toEqual(['transactions.add']);
    expect(runRules).not.toHaveBeenCalled();
    expect(payeeOf(result)).toBe('Cafe');
  });

  it('with true the rule follow-up is issued as before', async () => {
    const { result } = await device.run(() =>
      runMutationPipeline<number>(add, {
        coordinator: coordinator(),
        services: () => device.services,
        runContinuousRules: true,
        runRules: (budgetId, ids) => device.runtime.runContinuousRules(budgetId, ids),
      })
    );

    expect(device.outbox.map((m) => m.op)).toEqual(['transactions.add', 'rules.execute']);
    expect(payeeOf(result)).toBe('Coffee Shop');
  });

  it('the app path (AppRuntime.executeMutation) still runs the rule follow-up', async () => {
    const id = await device.local<number>(add.op, add.payload as Record<string, unknown>);

    expect(device.outbox.map((m) => m.op)).toEqual(['transactions.add', 'rules.execute']);
    expect(payeeOf(id)).toBe('Coffee Shop');
  });

  it('pipeline.ts imports nothing from @shared/lib/analytics', () => {
    const source = readFileSync(resolve(__dirname, 'pipeline.ts'), 'utf8');
    const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map(
      (m) => m[1]!
    );
    expect(imports.length).toBeGreaterThan(0);
    expect(
      imports.filter((path) =>
        /@shared\/lib\/analytics|toast|@lingui|@shared\/runtime\/global/.test(path)
      )
    ).toEqual([]);
  });
});
