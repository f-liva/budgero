import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZERO_MILLI } from '@budgero/core/money/index.js';
import { createHeadlessDatabase } from '../src/platform/database.js';
import { servicesFor } from '../src/platform/services.js';
import { Verdicts } from '../src/writes/verdict.js';
import { WriteEngine } from '../src/writes/engine.js';
import { bodyHash } from '../src/writes/canonical.js';
import type { HeadlessState } from '../src/state.js';
import type { Ledger } from '../src/platform/ledger.js';
import { apiFixture, CONFIG, READ, WRITE, type Fixture } from './api-fixture.js';

const KEY = 'key-0000000000000001';
let db: unknown;
let budgetId: number;
let acct1: number;
let acct2: number;
let f: Fixture | undefined;
let specs: Array<{ op: string; payload: any; idempotencyKey?: string }>;
let diag = { cursor: 0, catchUpInProgress: false, pendingCount: 0, connected: true, receiveIdle: true };

beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  db = await createHeadlessDatabase();
  const s = servicesFor(db as object);
  budgetId = await s.budgets.createBudget({ name: 'B', display_currency: 'EUR', badge_icon: 'x', number_format: 'en-US', create_default_categories: true });
  acct1 = (await s.accounts.createAccount('A', budgetId, 'checking', 'EUR', ZERO_MILLI)).ID;
  acct2 = (await s.accounts.createAccount('B', budgetId, 'savings', 'EUR', ZERO_MILLI)).ID;
  vi.restoreAllMocks();
});
beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  specs = [];
});
afterEach(async () => { await f?.close(); f = undefined; vi.restoreAllMocks(); });
afterAll(() => { db = undefined; });

/** A real engine over the fixture's ledger; the pipeline is a fake that records each spec and then fails in prepare. */
async function setup(state: HeadlessState, allowDestructive = false, seed?: (ledger: Ledger) => Promise<void>): Promise<Fixture> {
  const fx = await apiFixture({ state, db, over: { config: { ...CONFIG, budgetId, readOnly: false, allowDestructive } }, seed: seed ? ({ ledger }) => seed(ledger) : undefined });
  const ledger = fx.ctx.ledger!;
  const verdicts = new Verdicts({ ledger, sm: fx.ctx.sm, onReordered: () => {} });
  fx.ctx.writes = new WriteEngine({
    sm: fx.ctx.sm, ledger, verdicts, applyPhaseLock: fx.ctx.applyPhaseLock, dir: fx.ctx.dir, quarantine: { blocking: () => false },
    diagnostics: () => diag, blobCheckPassed: () => true,
    run: async (spec) => { specs.push(spec as never); throw new Error('prepare failed'); },
    exit: () => {}, halt: async () => {},
  });
  f = fx;
  return fx;
}
const post = (fx: Fixture, op: string, body: unknown, key: string | null = KEY, token = WRITE) =>
  fx.req('POST', `/v1/ops/${op}`, token, undefined, { headers: key ? { 'idempotency-key': key } : {}, body: typeof body === 'string' ? body : JSON.stringify(body) });
const PAYEE = { name: 'Shop' };
const TRANSFER = () => ({ source: { accountId: acct1, date: '2026-11-26', outflow: 5 }, destination: { accountId: acct2, date: '2026-11-26', inflow: 5 } });

describe('POST /v1/ops/{op}', () => {
  it('closed op ⇒ 403 policy', async () => {
    const fx = await setup('live');
    const r = await post(fx, 'history.undo', {});
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'policy' });
    expect(fx.ctx.ledger!.byKey(KEY)).toBeUndefined();
  });

  it('destructive: refused without allowDestructive, executes with it', async () => {
    let fx = await setup('live');
    expect((await post(fx, 'payees.removeUnused', { ids: [1] })).status).toBe(403);
    expect(specs).toHaveLength(0);
    await fx.close();
    fx = await setup('live', true);
    await post(fx, 'payees.removeUnused', { ids: [1] });
    expect(specs.map((s) => s.op)).toEqual(['payees.removeUnused']);
  });

  it('missing / short / dotted Idempotency-Key ⇒ 422 schema', async () => {
    const fx = await setup('live');
    for (const k of [null, 'a'.repeat(15), 'a'.repeat(15) + '.']) {
      const r = await post(fx, 'payees.add', PAYEE, k);
      expect(r.status).toBe(422);
      expect(await r.json()).toEqual({ error: 'schema', field: 'Idempotency-Key' });
    }
  });

  it.each([['invalid JSON', '{nope'], ['array', '[]'], ['70 KiB', JSON.stringify({ name: 'x'.repeat(70 * 1024) })]])(
    '%s body ⇒ 422 schema body, ledger untouched, a valid retry proceeds',
    async (_n, body) => {
      const fx = await setup('live');
      const r = await post(fx, 'payees.add', body);
      expect(r.status).toBe(422);
      expect(await r.json()).toEqual({ error: 'schema', field: 'body' });
      expect(fx.ctx.ledger!.byKey(KEY)).toBeUndefined();
      await post(fx, 'payees.add', PAYEE);
      expect(specs).toHaveLength(1);
    },
  );

  it('unknown args ⇒ 422 schema with field; foreign id ⇒ 422 (ownership), no ledger record', async () => {
    const fx = await setup('live');
    let r = await post(fx, 'payees.add', { name: 'x', bogus: 1 });
    expect(r.status).toBe(422);
    expect((await r.json()).field).toBe('bogus');
    r = await post(fx, 'accounts.update', { id: 999_999, name: 'x' });
    expect(r.status).toBe(422);
    expect(fx.ctx.ledger!.byKey(KEY)).toBeUndefined();
  });

  it('read token ⇒ 403 role', async () => {
    const fx = await setup('live');
    expect((await post(fx, 'payees.add', PAYEE, KEY, READ)).status).toBe(403);
  });

  it('not_configured ⇒ 503', async () => {
    f = await apiFixture({ state: 'not_configured' });
    expect((await f.req('POST', '/v1/ops/payees.add', WRITE)).status).toBe(503);
  });

  it('draining + new key ⇒ 503', async () => {
    const fx = await setup('draining');
    expect((await post(fx, 'payees.add', PAYEE)).status).toBe(503);
    expect(specs).toHaveLength(0);
  });

  it('outbox_blocked + retry of an acked key ⇒ 200 from the record', async () => {
    const fx = await setup('outbox_blocked', false, (ledger) =>
      ledger.upsert({
        key: KEY, bodyHash: bodyHash('POST', '/v1/ops/payees.add', PAYEE), nonce: 'n', base: 0, reordered: false, partial: false, generated: {},
        ops: [{ opId: 'hdl_a', state: 'acked', version: 3 }],
      } as never));
    const r = await post(fx, 'payees.add', PAYEE);
    expect(r.status).toBe(200);
    expect(specs).toHaveLength(0);
  });

  it('same key, different body ⇒ 422 key_reuse', async () => {
    const fx = await setup('outbox_blocked', false, (ledger) =>
      ledger.upsert({ key: KEY, bodyHash: bodyHash('POST', '/v1/ops/payees.add', PAYEE), nonce: 'n', base: 0, reordered: false, partial: false, generated: {}, ops: [{ opId: 'hdl_a', state: 'acked', version: 3 }] } as never));
    const r = await post(fx, 'payees.add', { name: 'Other' });
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ error: 'key_reuse' });
  });

  it('addTransfer: route generates transferId into the args and the record; a retry keeps it', async () => {
    const fx = await setup('live');
    await post(fx, 'transactions.addTransfer', TRANSFER());
    const first = specs[0]!.payload.transferId as string;
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(fx.ctx.ledger!.byKey(KEY)!.generated.transferId).toBe(first);
    expect(specs[0]!.payload.source.accountId).toBe(acct1);
    expect((await post(fx, 'transactions.addTransfer', { ...TRANSFER(), transferId: 'x' })).status).toBe(422); // never the caller's
  });

  it('addTransfer retry of an unexecuted (intent) record re-executes with the recorded transferId', async () => {
    const fx = await setup('live', false, (ledger) =>
      ledger.upsert({
        key: KEY, bodyHash: bodyHash('POST', '/v1/ops/transactions.addTransfer', TRANSFER()), nonce: 'n', base: 0, reordered: false, partial: false,
        generated: { transferId: 'recorded-id' }, ops: [{ opId: 'hdl_t', state: 'intent', create: true }],
      } as never));
    await post(fx, 'transactions.addTransfer', TRANSFER());
    expect(specs).toHaveLength(1);
    expect(specs[0]!.payload.transferId).toBe('recorded-id');
  });
});
