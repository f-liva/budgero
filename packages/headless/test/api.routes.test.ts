import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHeadlessDatabase } from '../src/platform/database.js';
import type { HeadlessState } from '../src/state.js';
import { matchToken } from '../src/api/server.js';
import { ADMIN, apiFixture, CONFIG, entry, READ, record, TOKENS, WRITE, type Fixture } from './api-fixture.js';

const STATES: HeadlessState[] = ['not_configured', 'bootstrapping', 'draining', 'live', 'outbox_blocked', 'halted', 'shutting_down'];

// §7.3, one row per route; `bootstrapping` reads are 503 until the activation report (readsOpen) is accepted
const TABLE: Array<[string, string, string | undefined, number[]]> = [
  ['GET', '/healthz', undefined, [200, 200, 200, 200, 503, 503, 503]],
  ['GET', '/v1/status', ADMIN, [200, 200, 200, 200, 200, 200, 200]],
  ['GET', '/v1/mutations/hdl_x', READ, [404, 200, 200, 200, 200, 200, 200]],
  ['GET', '/v1/accounts', READ, [503, 503, 503, 200, 503, 503, 503]],
  ['POST', '/v1/unrouted', WRITE, [503, 503, 503, 503, 503, 503, 503]], // routed writes: api.writes / wrappers tests
  ['POST', '/v1/admin/quarantine/k1/ack', ADMIN, [404, 200, 200, 200, 200, 200, 503]],
  ['POST', '/v1/admin/quarantine/k1/retry', ADMIN, [404, 409, 409, 200, 409, 409, 503]],
  ['POST', '/v1/admin/outbox/hdl_x/drop', ADMIN, [404, 409, 409, 409, 200, 409, 503]],
];
const CASES = TABLE.flatMap(([method, path, token, codes]) =>
  STATES.map((state, i) => [method, path, state, token, codes[i]!] as const));

let db: unknown;
let f: Fixture | undefined;
let out: ReturnType<typeof vi.spyOn>;
beforeAll(async () => { db = await createHeadlessDatabase(); });
beforeEach(() => { out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true); });
afterEach(async () => { await f?.close(); f = undefined; vi.restoreAllMocks(); });
afterAll(() => { db = undefined; });

// writes on: the table's write rows are write mode (read-only answers 403 read_only, api.writes.test.ts)
const seeded = (state: HeadlessState, readsOpen = false) =>
  apiFixture({
    state, db, readsOpen, over: { config: { ...CONFIG, readOnly: false } },
    seed: async ({ ledger, quarantine, outbox }) => {
      await outbox.save('space', [entry('hdl_x')]);
      await ledger.upsert(record('key-1', [{ opId: 'hdl_x', state: 'nacked' }]));
      await quarantine.upsert({ key: 'k1', version: 7, op: 'transactions.add', error: { name: 'E', message: 'm' }, at: 'now', tainted: false });
    },
  });

describe('§7.3 route × state table', () => {
  it.each(CASES)('%s %s in %s ⇒ %i', async (method, path, state, token, code) => {
    f = await seeded(state);
    const res = await f.req(method, path, token);
    expect(res.status).toBe(code);
    expect(res.headers.get('content-type')).toBe('application/json');
    await res.json();
  });

  it('listens on IPv6 loopback too: Lazycat containers resolve localhost to ::1 first', async () => {
    f = await apiFixture({ state: 'live' });
    const r = await fetch(`http://[::1]:${f.port}/healthz`);
    expect(r.status).toBe(200);
  });

  it('reads in bootstrapping after the activation report ⇒ 200 + stale: true', async () => {
    f = await seeded('bootstrapping', true);
    const res = await f.req('GET', '/v1/accounts', READ);
    expect(res.status).toBe(200);
    expect((await res.json()).stale).toBe(true);
  });

  it('/v1/status nack fields: defaults, then the live values', async () => {
    f = await seeded('live');
    expect(await (await f.req('GET', '/v1/status', ADMIN)).json()).toMatchObject({ last_nack: null, outbox_divergent: false });
    await f.close();
    const nacks = { last: { id: 'hdl_x', code: 'invalid', at: '2026-11-26T10:00:00.000Z' }, divergent: true };
    f = await apiFixture({ state: 'outbox_blocked', db, over: { nacks } });
    expect(await (await f.req('GET', '/v1/status', ADMIN)).json()).toMatchObject({ last_nack: nacks.last, outbox_divergent: true });
  });

  it('reads in live are not stale', async () => {
    f = await seeded('live');
    expect((await (await f.req('GET', '/v1/accounts', READ)).json()).stale).toBe(false);
  });

  it('every write method without a route yet answers 503 not_ready', async () => {
    f = await seeded('live');
    for (const [m, p] of [['PATCH', '/v1/accounts/1'], ['DELETE', '/v1/categories/1'], ['PUT', '/v1/unrouted']]) {
      const res = await f.req(m!, p!, WRITE);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'not_ready' });
    }
  });

  it('healthz body is {state, reason}', async () => {
    f = await seeded('halted');
    f.ctx.sm.reason = 'auth_failed';
    expect(await (await f.req('GET', '/healthz')).json()).toEqual({ state: 'halted', reason: 'auth_failed' });
  });

  it('unknown route ⇒ 404 not_found', async () => {
    f = await seeded('live');
    const res = await f.req('GET', '/v1/nope', READ);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});

describe('auth', () => {
  it('missing bearer ⇒ 401', async () => {
    f = await seeded('live');
    const res = await f.req('GET', '/v1/accounts');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('unknown or prefix token ⇒ 401', async () => {
    f = await seeded('live');
    expect((await f.req('GET', '/v1/status', 'nope')).status).toBe(401);
    expect((await f.req('GET', '/v1/status', READ.slice(0, -1))).status).toBe(401);
    expect((await f.req('GET', '/v1/status', READ + 'x')).status).toBe(401);
  });

  it('read token on an admin route ⇒ 403 role; write token on admin ⇒ 403; read token on a write ⇒ 403', async () => {
    f = await seeded('live');
    for (const [m, p, t] of [['POST', '/v1/admin/quarantine/k1/ack', READ], ['POST', '/v1/admin/quarantine/k1/ack', WRITE], ['POST', '/v1/transactions', READ]]) {
      const res = await f.req(m!, p!, t);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'role' });
    }
  });

  it('/v1/status needs a bearer once configured, not in not_configured', async () => {
    f = await seeded('live');
    expect((await f.req('GET', '/v1/status')).status).toBe(401);
    await f.close();
    f = await apiFixture({ state: 'not_configured' });
    expect((await f.req('GET', '/v1/status')).status).toBe(200);
  });

  it('a token is never echoed in a body nor written to the log', async () => {
    f = await seeded('live');
    const bodies: string[] = [];
    for (const t of [...TOKENS.map((x) => x.token), 'wrong-token-0123456789']) {
      for (const [m, p] of [['GET', '/v1/status'], ['POST', '/v1/admin/quarantine/k1/ack'], ['GET', '/v1/nope'], ['POST', '/v1/transactions']]) {
        bodies.push(await (await f.req(m!, p!, t)).text());
      }
    }
    const logged = out.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    for (const t of TOKENS) {
      expect(bodies.join('\n')).not.toContain(t.token);
      expect(logged).not.toContain(t.token);
    }
    expect(logged).not.toContain('wrong-token');
  });

  it('matchToken: exact match only, first configured token wins', () => {
    expect(matchToken(`Bearer ${ADMIN}`, TOKENS)?.role).toBe('admin');
    expect(matchToken(`bearer ${ADMIN}`, TOKENS)?.role).toBe('admin'); // scheme is case-insensitive
    expect(matchToken(`BEARER ${READ}`, TOKENS)?.role).toBe('read');
    expect(matchToken(`Basic ${ADMIN}`, TOKENS)).toBeUndefined();
    expect(matchToken(`Bearer ${ADMIN} x`, TOKENS)).toBeUndefined();
    expect(matchToken(undefined, TOKENS)).toBeUndefined();
    expect(matchToken('Bearer ', TOKENS)).toBeUndefined();
  });
});

describe('GET /v1/debug/db (--bench only)', () => {
  it('404 without bench, even for admin', async () => {
    f = await seeded('live');
    expect((await f.req('GET', '/v1/debug/db', ADMIN)).status).toBe(404);
  });

  it('with bench: admin gets db.backup() bytes, read token 403', async () => {
    f = await apiFixture({ state: 'live', db, over: { bench: true } });
    expect((await f.req('GET', '/v1/debug/db', READ)).status).toBe(403);
    const res = await f.req('GET', '/v1/debug/db', ADMIN);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(bytes.subarray(0, 15)).toString()).toBe('SQLite format 3');
    expect(bytes.length).toBe((await (db as { backup(): Promise<Uint8Array> }).backup()).length);
  });
});

describe('server lifecycle', () => {
  it('listens until close() and logs the port once', async () => {
    f = await apiFixture({ state: 'not_configured' });
    expect((await f.req('GET', '/healthz')).status).toBe(200);
    const lines = out.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('api listening'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).port).toBeGreaterThan(0);
  });
});
