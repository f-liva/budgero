import type { MutationSpec } from '@budgero/runtime';
import { countRebuilds } from '../api/routes-status.js';
import { json, type Result } from '../api/result.js';
import type { HaltReason } from '../exit-codes.js';
import { Mutex } from '../locks.js';
import { log } from '../logging.js';
import type { Ledger, LedgerRecord } from '../platform/ledger.js';
import { OutboxWriteError } from '../platform/queue-storage.js';
import type { ExitCode, StateMachine } from '../state.js';
import { bodyHash, newNonce, opIdFor } from './canonical.js';
import { answerBody, decide } from './ledger-rules.js';
import type { Verdicts } from './verdict.js';

const WAIT_MS = 30_000; // §8.1.5
const APPLY_THROW_LIMIT = 5; // more than 5 exits 76 in 10 min ⇒ 429 (§7.6)

export interface WriteRequest {
  key: string;
  method: string;
  path: string;
  body: unknown;
  /** Validated by the route (policy + schema, §9). */
  ops: Array<{ op: string; args: Record<string, unknown>; create: boolean }>;
  generated?: { transferId?: string };
}

export interface EngineDeps {
  sm: StateMachine;
  ledger: Ledger;
  verdicts: Verdicts;
  applyPhaseLock: Mutex;
  dir: string;
  quarantine: { blocking(): boolean };
  diagnostics(): { cursor: number; catchUpInProgress: boolean; pendingCount: number; connected: boolean; receiveIdle: boolean } | null;
  blobCheckPassed(): boolean;
  /** One op through the U6 pipeline; `onPrepared` fires after prepare, before execute. */
  run(spec: MutationSpec, onPrepared: () => void): Promise<{ result: unknown }>;
  exit(code: ExitCode, reason: string): void;
  halt(reason: HaltReason): Promise<void>;
}

type InFlight = { key: string; landed: string[]; settle(r: Result): void };

/** §8.1: one write request at a time, from the idempotency ledger to the answer. */
export class WriteEngine {
  private readonly writeLock = new Mutex();
  private inFlight: InFlight | undefined; // the request in step 5, if any

  constructor(private readonly d: EngineDeps) {}

  async execute(req: WriteRequest): Promise<Result> {
    const hash = bodyHash(req.method, req.path, req.body);
    for (;;) {
      const release = await this.writeLock.acquire();
      let keep = false;
      try {
        const rec = this.d.ledger.byKey(req.key);
        const d = decide(rec, hash);
        if (d.kind === 'key_reuse') return json(422, { error: 'key_reuse' });
        if (d.kind === 'answer') return json(d.status, d.body);
        // §7.3 footnote 1: nothing moves in outbox_blocked
        if (d.kind !== 'proceed' && this.d.sm.state === 'outbox_blocked') return json(202, answerBody(rec!, { status: 'blocked' }));
        if (d.kind === 'wait') {
          release(); // §8.1.1: other requests run while this one waits on its queued ops
          const outcome = await this.d.verdicts.waitDequeued(d.opIds, WAIT_MS);
          if (outcome !== 'all') return this.fromRecord(req.key);
          continue; // dequeued: decide again (an intent op behind them is re-executed)
        }
        const out = await this.apply(req, hash, rec, d.kind === 'reexecute' ? d.fromIndex : 0);
        keep = out.keep;
        return await out.answer;
      } finally {
        if (!keep) release(); // an apply throw holds the write lock until exit (§7.5.6)
      }
    }
  }

  /** §7.6 rebuild: answer the request still waiting in step 5 at once. */
  async answerInFlight(): Promise<void> {
    const f = this.inFlight;
    if (f) f.settle(this.fromRecord(f.key));
    // shortcut: one macrotask lets the server write the answer before the exit; upgrade to a flush ack from
    // the HTTP layer if responses are ever streamed
    await new Promise((r) => setImmediate(r));
  }

  /** §7.6 rebuild (76): the in-flight request's landed ops dequeue, or `ms` passes. */
  async waitLandedDequeues(ms: number): Promise<void> {
    const f = this.inFlight;
    if (f) await this.d.verdicts.waitDequeued(f.landed, ms);
  }

  /** Steps 2–5 under the apply-phase lock; `from` is the first 0-based op index to execute. */
  private async apply(req: WriteRequest, hash: string, prev: LedgerRecord | undefined, from: number): Promise<{ answer: Promise<Result>; keep: boolean }> {
    const { sm, ledger, verdicts } = this.d;
    const releaseApply = await this.d.applyPhaseLock.acquire();
    try {
      const closed = this.gate();
      if (closed) return { answer: Promise.resolve(closed), keep: false };
      if ((await countRebuilds(this.d.dir)).applyThrows10m > APPLY_THROW_LIMIT) {
        return { answer: Promise.resolve(json(429, { error: 'rebuild_window' })), keep: false };
      }
      const base = Math.max(this.d.diagnostics()!.cursor, verdicts.highestAck());
      const nonce = prev?.nonce ?? newNonce();
      const rec: LedgerRecord = prev
        ? { ...prev, base } // §8.3 re-execution: same opIds, base refreshed
        : {
            key: req.key, bodyHash: hash, nonce, base, reordered: false, partial: false, generated: req.generated ?? {},
            ops: req.ops.map((o, i) => ({ opId: opIdFor(nonce, i + 1), state: 'intent' as const, ...(o.create ? { create: true } : {}) })),
          };
      await ledger.upsert(rec);
      const todo = rec.ops.map((o, i) => (i >= from && o.state === 'intent' ? i : -1)).filter((i) => i >= 0);
      verdicts.expect(req.key, base, todo.map((i) => rec.ops[i]!.opId));

      const landed: string[] = [];
      let fail: { i: number; phase: 'prepare' | 'apply' | 'outbox' } | undefined;
      for (const i of todo) {
        const opId = rec.ops[i]!.opId;
        let prepared = false;
        try {
          const out = await this.d.run({ op: req.ops[i]!.op, payload: req.ops[i]!.args, idempotencyKey: opId }, () => { prepared = true; });
          landed.push(opId);
          void ledger.setOpState(opId, { result: out.result }).catch((err) => log('error', 'ledger result write failed', { opId, err }));
        } catch (err) {
          const phase = err instanceof OutboxWriteError ? 'outbox' : prepared ? 'apply' : 'prepare';
          // apply left partial writes in memory: no new write may pass the gate (§7.5.6)
          if (phase === 'apply') sm.set('draining', 'apply_throw');
          log('error', 'write op threw', { record: req.key, opId, index: i + 1, phase, err });
          fail = { i, phase };
          break;
        }
      }

      if (fail) {
        const r = ledger.byKey(req.key)!;
        r.ops[fail.i]!.state = fail.phase === 'outbox' ? 'unknown' : 'failed';
        for (const o of r.ops.slice(fail.i + 1)) o.state = 'skipped';
        if (fail.i > 0) r.partial = true;
        await ledger.upsert(r);
        if (fail.phase === 'outbox') {
          void this.d.halt('outbox_write_failed');
          return { answer: Promise.resolve(json(202, answerBody(r, { status: 'unknown' }))), keep: false };
        }
      }
      // armed before the apply-phase lock is released, so a rebuild waiting on it finds this request
      const answer = new Promise<Result>((resolve) => {
        const f: InFlight = {
          key: req.key,
          landed,
          settle: (r) => {
            if (this.inFlight === f) this.inFlight = undefined;
            resolve(r);
          },
        };
        this.inFlight = f;
        void verdicts.waitDequeued(landed, WAIT_MS).then(() => f.settle(this.fromRecord(req.key)));
      });
      const keep = fail?.phase === 'apply';
      if (keep) this.d.exit(76, 'apply_throw');
      return { answer, keep };
    } finally {
      releaseApply();
    }
  }

  /** §8.1 step 2; undefined when open. */
  private gate(): Result | undefined {
    const g = this.d.diagnostics();
    const blocking = this.d.quarantine.blocking();
    const open = this.d.sm.state === 'live' && !!g && !g.catchUpInProgress && g.pendingCount === 0 && g.connected && g.receiveIdle
      && this.d.blobCheckPassed() && !blocking;
    if (open) return undefined;
    return json(503, { error: (g?.pendingCount ?? 0) > 0 ? 'pending' : blocking ? 'quarantine_pending' : 'not_ready' });
  }

  /** The record's answer now: reordered at once, a settled rule answer, else 202 pending (never 200 unacked). */
  private fromRecord(key: string): Result {
    const rec = this.d.ledger.byKey(key)!;
    if (rec.reordered) return json(200, answerBody(rec));
    const d = decide(rec, rec.bodyHash);
    // a drop answers 202 to the request in flight (§7.6); the retry gets the 409
    if (d.kind === 'answer' && d.status !== 409) return json(d.status, d.body);
    return json(202, answerBody(rec, { status: 'pending' }));
  }
}
